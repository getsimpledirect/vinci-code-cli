/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import { writeSync } from "node:fs";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
// [vinci] Print-mode recovery instructions depend on session persistence.
import {
	isVinciGatewayTimeout,
	vinciGatewayTimeoutPrintText,
	vinciWrapUpTimeoutPrintText,
} from "../../../../vinci/extensions/lib/vinci-gateway-timeout.ts";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { emitSessionBeforeExitEvent } from "../core/extensions/runner.ts";
import { flushRawStdout, writeRawStdout } from "../core/output-guard.ts";
import { vinciMaskEnabled, vinciMaskSecrets } from "../core/vinci-mask-secrets.ts";
import { VinciStreamMask, vinciMaskStreamJson } from "../core/vinci-stream-mask.ts";
import { killTrackedDetachedChildren } from "../utils/shell.ts";

// The 180000ms default is deliberately generous to avoid false kills during slow provider activity;
// genuine silent wedges have lasted hours, so it remains a useful bound.
const VINCI_PRESTREAM_TIMEOUT_MS = 180_000;
const VINCI_PRESTREAM_TIMEOUT_MAX_MS = 300_000;
export let terminating = false;

export function setPrintModeTerminatingForTest(value: boolean): void {
	terminating = value;
}

export interface PrintModeLivenessClock {
	setTimeout(callback: () => void, timeoutMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface PrintModeLivenessWatchdog {
	activity(): void;
	toolExecutionStart(toolCallId: string): void;
	toolHooksStart(toolCallId: string): void;
	toolExecutionEnd(toolCallId: string): void;
	turnBoundary(): void;
	cancel(): void;
}

export interface StartupLivenessWatchdog {
	cancel(): void;
}

const printModeLivenessClock: PrintModeLivenessClock = {
	setTimeout: (callback, timeoutMs) => setTimeout(callback, timeoutMs),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

let startupLivenessWatchdog: StartupLivenessWatchdog | undefined;

// [vinci #180] The watchdog bounds a pre-stream wedge honestly, but every occurrence printed the
// same one sentence — so a wedge that recurs in waves stayed undiagnosable for weeks. Startup now
// leaves a breadcrumb: the last phase it entered is reported when the watchdog fires, which turns
// "it hung" into "it hung in <phase>". Deliberately a plain string with no allocation on the hot
// path — this runs before anything is initialised, so it cannot depend on logging or settings.
let startupPhase = "process start";

/** Record the startup phase now in flight. Cheap, and safe to call before any service exists. */
export function markStartupPhase(phase: string): void {
	startupPhase = phase;
}

export function currentStartupPhase(): string {
	return startupPhase;
}

function cancelStartupLivenessWatchdog(): void {
	startupLivenessWatchdog?.cancel();
	startupLivenessWatchdog = undefined;
}

export function armStartupLivenessWatchdog(
	clock: PrintModeLivenessClock = printModeLivenessClock,
): StartupLivenessWatchdog {
	cancelStartupLivenessWatchdog();
	const timeoutMs = printModePrestreamTimeoutMs();
	let active = true;
	let handle: unknown;

	const stopTimer = (): void => {
		if (handle === undefined) return;
		clock.clearTimeout(handle);
		handle = undefined;
	};

	const armTimer = (): void => {
		if (!active) return;
		stopTimer();
		handle = clock.setTimeout(() => {
			handle = undefined;
			if (!active || terminating) return;
			active = false;
			writeSync(
				2,
				`BLOCKED: Startup did not complete within ${timeoutMs}ms; the run was stopped before the first prompt. ` +
					`Last startup phase reached: ${startupPhase}.\n`,
			);
			killTrackedDetachedChildren();
			process.exit(1);
		}, timeoutMs);
	};

	armTimer();

	const cancel = (): void => {
		if (!active) return;
		active = false;
		stopTimer();
	};

	startupLivenessWatchdog = { cancel };
	return startupLivenessWatchdog;
}

export function armPrintModeLivenessWatchdog(
	onTimeout: () => void,
	timeoutMs: number,
	clock: PrintModeLivenessClock = printModeLivenessClock,
): PrintModeLivenessWatchdog {
	let active = true;
	// Ids of tools whose OWN execution window is open (started, no hooks-start/end seen yet).
	// Set membership — not a counter — so duplicate or stray end/hooks events are no-ops by
	// construction and can never underflow the suspension state of a still-running sibling.
	const executing = new Set<string>();
	let handle: unknown;

	const stopTimer = (): void => {
		if (handle === undefined) return;
		clock.clearTimeout(handle);
		handle = undefined;
	};

	const armTimer = (): void => {
		if (!active || executing.size > 0) return;
		stopTimer();
		handle = clock.setTimeout(() => {
			handle = undefined;
			if (!active || executing.size > 0 || terminating) return;
			active = false;
			onTimeout();
		}, timeoutMs);
	};

	armTimer();

	const activity = (): void => {
		if (!active || executing.size > 0) return;
		armTimer();
	};

	const toolExecutionStart = (toolCallId: string): void => {
		if (!active) return;
		executing.add(toolCallId);
		stopTimer();
	};

	// The tool's own work is done; its extension hooks are ours to bound, so the timer re-arms.
	const toolHooksStart = (toolCallId: string): void => {
		if (!active) return;
		executing.delete(toolCallId);
		if (executing.size === 0) armTimer();
	};

	const toolExecutionEnd = (toolCallId: string): void => {
		if (!active) return;
		executing.delete(toolCallId);
		if (executing.size === 0) armTimer();
	};

	// A turn boundary proves no tool is still executing. Without this, an execution window whose
	// end event never arrived (abort racing the emit) would suspend the watchdog for the rest of
	// the prompt — reintroducing the unbounded silent hang this watchdog exists to prevent.
	const turnBoundary = (): void => {
		if (!active) return;
		executing.clear();
		armTimer();
	};

	const cancel = (): void => {
		if (!active) return;
		active = false;
		stopTimer();
	};

	return { activity, toolExecutionStart, toolHooksStart, toolExecutionEnd, turnBoundary, cancel };
}

export function printModePrestreamTimeoutMs(): number {
	const parsed = Number(process.env.VINCI_PRESTREAM_TIMEOUT_MS);
	return Number.isInteger(parsed) && parsed >= 1 && parsed <= VINCI_PRESTREAM_TIMEOUT_MAX_MS
		? parsed
		: VINCI_PRESTREAM_TIMEOUT_MS;
}

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** [vinci] Session selection permits resuming with a bare -c. */
	continueCommand?: boolean;
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
/**
 * Decide a print-mode run's exit code. Extracted so the invariant can be tested without a live
 * provider, and so it cannot drift back inside a mode guard.
 *
 * THE INVARIANT: a provider/stream failure is non-zero in EVERY output mode. This whole decision
 * used to sit inside `if (mode === "text")`, so `--mode json` returned 0 when the provider errored —
 * and json is the mode scripted callers use. That is the same bug the text path was fixed for on
 * 2026-07-16 ("scripted callers must not read exit 0 as success"), left live in the other mode.
 * Observed for real 2026-07-28: a provider outage returned 500s and corpus runs driving
 * `vinci --mode json -p` recorded exit 0 on runs that did nothing at all.
 */
export function printModeExitCode({
	mode,
	lastMessage,
	submitted,
	headlessExitHint,
	// [vinci] Terminal notices shared by text and JSON.
	closingNotice,
	continueCommand = false,
	verifiedWrapUpTimeout = false,
	deferredCapAbort = false,
}: {
	mode: "text" | "json";
	lastMessage:
		| { role?: string; stopReason?: string; errorMessage?: string; provider?: string; errorCode?: string }
		| undefined;
	submitted: string[];
	headlessExitHint?: number;
	// [vinci]
	closingNotice?: string;
	continueCommand?: boolean;
	/** [vinci] The recorded outcome is DONE: the work was verified before the wrap-up hit the limit. */
	verifiedWrapUpTimeout?: boolean;
	deferredCapAbort?: boolean;
}): { exitCode: number; emitText: boolean; message?: string } {
	if (lastMessage?.role !== "assistant") {
		const lastInput = (submitted[submitted.length - 1] ?? "").trim();
		if (submitted.every((m) => m.trim() === "")) {
			return {
				exitCode: 2,
				emitText: false,
				message: 'No prompt was provided — pass a request, e.g. vinci -p "add a login form".',
			};
		}
		// A real command token (`/undo`, `/model gpt`), NOT a path-like prompt (`/etc/hosts is wrong`).
		if (/^\/[a-z][a-z0-9-]*(?:\s|$)/.test(lastInput)) return { exitCode: 0, emitText: false };
		return {
			exitCode: 1,
			emitText: false,
			message: "The run ended without a final answer (provider or stream failure).",
		};
	}
	if (lastMessage.stopReason === "error") {
		return {
			exitCode: 1,
			emitText: false,
			message: isVinciGatewayTimeout(lastMessage)
				? verifiedWrapUpTimeout
					? vinciWrapUpTimeoutPrintText() // [vinci] verified work is complete: no "wasn't finished", no command
					: vinciGatewayTimeoutPrintText(continueCommand) // [vinci]
				: lastMessage.errorMessage || "Request error",
		};
	}
	if (lastMessage.stopReason === "aborted") {
		return {
			// [vinci] Ordinary aborts override exit hint 3 with operational failure 1; only a deferred cap turnstop preserves blocked exit 3.
			exitCode: deferredCapAbort && headlessExitHint === 3 ? 3 : 1,
			emitText: false,
			message: lastMessage.errorMessage || "Request aborted",
		};
	}
	if (lastMessage.stopReason === "length") {
		return {
			// [vinci] Keep verification-blocked exit 3 when the final response is also truncated.
			exitCode: headlessExitHint === 3 ? 3 : 1,
			emitText: mode === "text",
			message: "Warning: the response was cut off at the output limit and is incomplete.",
		};
	}
	// [vinci] Preserve assistant stdout even when the outcome contradicts its closing claim.
	return {
		exitCode: headlessExitHint ?? 0,
		emitText: mode === "text",
		...(headlessExitHint === 3 && closingNotice ? { message: closingNotice } : {}),
	};
}

/**
 * [vinci] The task outcome recorded for THIS run: a "vinci-task-outcome" custom entry that comes after the
 * last message entry on the branch (the receipt appends it at agent_end, after the final assistant
 * message). An outcome before that message belongs to an earlier run of a resumed session, and is
 * never used (it could name a failure this run did not have).
 */
export function latestRunOutcome(
	branch: readonly { type?: string; customType?: string; data?: unknown }[],
): Partial<{ state: string; hardStop: { source: string }; reason: string; wrapUpInterrupted: string }> | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type === "message") return undefined;
		if (entry?.type === "custom" && entry.customType === "vinci-task-outcome") {
			return entry.data as Partial<{
				state: string;
				hardStop: { source: string };
				reason: string;
				wrapUpInterrupted: string;
			}>;
		}
	}
	return undefined;
}

/** [vinci] CLI-147: a provider can repeat the request's key in its error, so stderr gets masked text only. */
function printError(text: string): void {
	console.error(vinciMaskEnabled() ? vinciMaskSecrets(text) : text);
}

export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	let exitCode = 0;
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	// A SHARED, cached disposal promise so every caller (the signal handler AND the finally block) awaits
	// the SAME in-progress dispose — the old `disposed` boolean let the second caller return instantly
	// without awaiting, racing a normal return against the signal's exit code.
	let disposePromise: Promise<void> | undefined;
	// When a signal is received, the intended process exit code (143 SIGTERM / 129 SIGHUP). The main flow
	// returns THIS when terminating, so whichever path exits first yields the same code (race made benign).
	let signalExitCode: number | undefined;
	let printRunId: string | undefined;
	let headlessHintApplied = false;
	let deferredCapAbort = false;
	let finalAssistantTimestamp: number | undefined;
	const signalCleanupHandlers: Array<() => void> = [];
	const timeoutMs = printModePrestreamTimeoutMs();
	let prestreamWatchdog: PrintModeLivenessWatchdog | undefined;
	// [vinci] --mode json with masking on: streamed bodies (text, thinking, tool-call arguments, tool output)
	// are held whole until their block or result ends, then written once, normalised and masked.
	const streamMask = new VinciStreamMask();
	// [vinci] Cleared when the liveness watchdog stops the run: events that arrive after its flush are not taken,
	// so nothing it released is released again.
	let acceptingEvents = true;
	const writeJsonEvent = (event: object): void => {
		writeRawStdout(`${JSON.stringify(vinciMaskStreamJson(event))}\n`);
	};
	// [vinci] Every end path writes what the stream still holds, masked: nothing held is dropped unwritten.
	// Returns whether anything was written.
	const flushHeldJson = (): boolean => {
		if (mode !== "json" || !vinciMaskEnabled()) return false;
		const held = streamMask.flush();
		for (const event of held) writeJsonEvent(event);
		return held.length > 0;
	};
	// [vinci] An exit path that flushed held text lets stdout drain (bounded) before exiting; otherwise the
	// exit is immediate, as before.
	const exitAfterFlush = (flushed: boolean, code: number | undefined): void => {
		if (!flushed) {
			process.exit(code);
			return;
		}
		void Promise.race([
			flushRawStdout().catch(() => {}),
			new Promise((resolve) => setTimeout(resolve, 1000)),
		]).finally(() => process.exit(code));
	};

	const cancelPrestreamWatchdog = (): void => {
		prestreamWatchdog?.cancel();
		prestreamWatchdog = undefined;
	};

	const promptWithPrestreamWatchdog = async (prompt: () => Promise<void>): Promise<void> => {
		if (terminating) return;
		cancelPrestreamWatchdog();
		cancelStartupLivenessWatchdog();
		const watchdog = armPrintModeLivenessWatchdog(() => {
			writeSync(
				2,
				`BLOCKED: The provider stopped responding (no activity for ${timeoutMs}ms); the print-mode run was stopped.\n`,
			);
			killTrackedDetachedChildren();
			// [vinci] stop taking events before the flush (a late end event would release its body again), then
			// the watchdog exit still writes what the stream held, masked
			terminating = true;
			acceptingEvents = false;
			unsubscribe?.();
			exitAfterFlush(flushHeldJson(), 1);
		}, timeoutMs);
		prestreamWatchdog = watchdog;
		try {
			await prompt();
		} finally {
			watchdog.cancel();
			if (prestreamWatchdog === watchdog) {
				prestreamWatchdog = undefined;
			}
		}
	};

	const disposeRuntime = (): Promise<void> => {
		if (!disposePromise) {
			disposePromise = (async () => {
				unsubscribe?.();
				await runtimeHost.dispose();
			})();
		}
		return disposePromise;
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				terminating = true;
				signalExitCode = signal === "SIGHUP" ? 129 : 143;
				// Record the code SYNCHRONOUSLY: even if this process later exits via the natural return
				// path (or the listener is removed), the signal's exit code stands, never a normal 0/1.
				process.exitCode = signalExitCode;
				cancelPrestreamWatchdog();
				cancelStartupLivenessWatchdog();
				const flushed = flushHeldJson(); // [vinci]
				killTrackedDetachedChildren();
				// Bound the signal-triggered dispose: a stalled shutdown handler must not hang the exit.
				void Promise.race([
					disposeRuntime().catch(() => {}),
					new Promise((resolve) => setTimeout(resolve, 5000)),
				]).finally(() => exitAfterFlush(flushed, signalExitCode)); // [vinci]
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	registerSignalHandlers();

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		// [vinci #27] A new print invocation invalidates any earlier exit attribution, including
		// when this invocation crashes before it can record a terminal decision.
		printRunId =
			process.env.VINCI_CODE === "1"
				? session.sessionManager.appendCustomEntry?.("vinci-print-start", { schemaVersion: 1 })
				: undefined;
		await session.bindExtensions({
			mode: mode === "json" ? "json" : "print",
			headlessNotify: (message, type = "info") => {
				// [vinci] CLI-160: a named wait of up to five minutes is no silent provider.
				prestreamWatchdog?.activity();
				const safe = vinciMaskEnabled() ? vinciMaskSecrets(message) : message;
				process.stderr.write(`[${type}] ${safe}\n`);
			},
			commandContextActions: {
				waitForIdle: () => session.agent.waitForIdle(),
				newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, navigateOptions) => {
					const result = await session.navigateTree(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, switchOptions) => {
					return runtimeHost.switchSession(sessionPath, switchOptions);
				},
				reload: async () => {
					await session.reload();
				},
			},
			onError: (err) => {
				printError(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});

		unsubscribe?.();
		flushHeldJson(); // [vinci] a rebind ends the previous stream
		unsubscribe = session.subscribe((event) => {
			if (!acceptingEvents) return; // [vinci] the watchdog stopped the run
			// Tool execution windows suspend the liveness timer — a long quiet local build is not a wedge.
			// Hooks run with the timer armed, and tool/boundary events are handled exclusively (not
			// also as generic activity) so the suspend/resume pairing has no ordering dependence.
			if (event.type === "tool_execution_start") {
				prestreamWatchdog?.toolExecutionStart(event.toolCallId);
			} else if (event.type === "tool_hooks_start") {
				prestreamWatchdog?.toolHooksStart(event.toolCallId);
			} else if (event.type === "tool_execution_end") {
				prestreamWatchdog?.toolExecutionEnd(event.toolCallId);
			} else if (event.type === "turn_end" || event.type === "agent_end") {
				prestreamWatchdog?.turnBoundary();
			} else {
				prestreamWatchdog?.activity();
			}
			const limit = event.type === "agent_end" && event.willRetry !== true ? session.vinciActionLimit : undefined;
			const actionLimit = limit === undefined ? undefined : { limit, resumeCommand: 'vinci -p -c "continue"' };
			if (actionLimit) {
				process.stderr.write(
					`Vinci stopped at the limit of ${limit} actions in one turn. To resume: ${actionLimit.resumeCommand} (same --session-dir).\n`,
				);
			}
			if (mode === "json") {
				const outputEvent = actionLimit ? { ...event, vinciActionLimit: actionLimit } : event;
				// [vinci] mask secrets in the JSON event stream too (assistant text + raw tool results
				// carry keys). Mask the structured event before serialization so redaction can never consume
				// JSON punctuation or turn numeric telemetry into invalid syntax. Same "piped to a log never
				// emits a live key" intent as the text path below — json includes raw tool output.
				// Streamed bodies are held whole until their block or result ends (VinciStreamMask).
				if (vinciMaskEnabled()) {
					for (const out of streamMask.process(outputEvent)) writeJsonEvent(out);
				} else {
					writeRawStdout(`${JSON.stringify(outputEvent)}\n`);
				}
			}
		});
	};

	try {
		if (mode === "json") {
			const header = session.sessionManager.getHeader();
			if (header) {
				if (vinciMaskEnabled()) {
					writeJsonEvent(header);
				} else {
					writeRawStdout(`${JSON.stringify(header)}\n`);
				}
			}
		}

		await rebindSession();

		if (initialMessage && !terminating) {
			await promptWithPrestreamWatchdog(() => session.prompt(initialMessage, { images: initialImages }));
		}

		for (const message of messages) {
			if (terminating) break;
			await promptWithPrestreamWatchdog(() => session.prompt(message));
		}

		// [vinci #194] A one-shot run must not decide its exit code while extensions still have
		// background work in flight: crew agents run for minutes after the main turn ends, and the
		// old flow exited 0 with a DONE "read-only" outcome while session_shutdown (which runs AFTER
		// the exit decision, in the finally) stopped them unfinished. Extensions await their work in
		// session_before_exit; agent results are delivered as follow-up turns, so after each pass the
		// mode waits for idle and re-checks — new work spawned by those turns gets its own pass. The
		// bound is a backstop against a pathological spawn loop, not a budget extensions should hit.
		if (!terminating) {
			for (let pass = 0; !terminating && session.extensionRunner && pass < 20; pass++) {
				const messagesBefore = session.state.messages.length;
				const emitted = await emitSessionBeforeExitEvent(session.extensionRunner, {
					type: "session_before_exit",
					mode,
				});
				if (!emitted) break;
				// Follow-up turns triggered by settled background work stream like any other turn and
				// get the same liveness watchdog: a provider wedge mid-integration must terminate the
				// run, not hang it forever. (The emit itself is unwatched on purpose — a long legit
				// crew wait is quiet on the session, and the crew narrates its own progress.)
				await promptWithPrestreamWatchdog(() => session.agent.waitForIdle());
				if (session.state.messages.length === messagesBefore) break;
			}
		}

		{
			const state = session.state;
			const lastMessage = state.messages[state.messages.length - 1];
			const submitted = [initialMessage, ...messages].filter((m): m is string => typeof m === "string");
			// ONE decision, shared by both modes. Keeping this inline is how `--mode json` drifted to
			// always-0 while text mode was fixed; printModeExitCode is unit-tested for both modes.
			const headlessExitHint = session.extensionRunner?.getHeadlessExitHint();
			deferredCapAbort = session.extensionRunner?.isDeferredCapAbort?.() ?? false;
			// [vinci] The latest outcome on this branch explains a blocked orchestration (CLI-125) or a
			// verified run whose wrap-up hit the 120-second limit.
			let closingNotice: string | undefined;
			let verifiedWrapUpTimeout = false;
			if (lastMessage?.role === "assistant") {
				const data = latestRunOutcome(session.sessionManager.getBranch?.() ?? []);
				if (
					headlessExitHint === 3 &&
					lastMessage.stopReason === "stop" &&
					data?.state === "BLOCKED" &&
					data.hardStop?.source === "orchestrate" &&
					typeof data.reason === "string"
				) {
					closingNotice = data.reason;
				}
				verifiedWrapUpTimeout =
					lastMessage.stopReason === "error" && data?.state === "DONE" && data.wrapUpInterrupted === "timeout";
			}
			const decision = printModeExitCode({
				mode,
				// [vinci] Check the active session again after any runtime rebind.
				closingNotice,
				verifiedWrapUpTimeout,
				continueCommand:
					options.continueCommand &&
					session.sessionManager.isPersisted?.() &&
					session.sessionManager.usesDefaultSessionDir?.(),
				lastMessage,
				submitted,
				headlessExitHint,
				deferredCapAbort,
			});
			headlessHintApplied =
				lastMessage?.role === "assistant" &&
				typeof headlessExitHint === "number" &&
				headlessExitHint > 0 &&
				decision.exitCode === headlessExitHint &&
				(lastMessage.stopReason === "stop" ||
					(deferredCapAbort && lastMessage.stopReason === "aborted" && headlessExitHint === 3));
			finalAssistantTimestamp = lastMessage?.role === "assistant" ? lastMessage.timestamp : undefined;
			if (decision.message) printError(decision.message);
			exitCode = decision.exitCode;
			if (decision.emitText && lastMessage?.role === "assistant") {
				for (const content of (lastMessage as AssistantMessage).content) {
					if (content.type === "text") {
						// [vinci] mask any secret the model echoed, same as the interactive TUI, so
						// `pi -p` output (which is often piped to a file/log) never emits a live key.
						writeRawStdout(`${vinciMaskEnabled() ? vinciMaskSecrets(content.text) : content.text}\n`);
					}
				}
			}
		}
	} catch (error: unknown) {
		printError(error instanceof Error ? error.message : String(error));
		headlessHintApplied = false;
		deferredCapAbort = false;
		exitCode = 1;
	} finally {
		cancelPrestreamWatchdog();
		cancelStartupLivenessWatchdog();
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		flushHeldJson(); // [vinci] an error path still writes what the stream held, masked
		await disposeRuntime();
		await flushRawStdout();
	}
	// A signal or failed cleanup must never inherit an earlier headless hint. Emit only after
	// disposal/output flush complete, and bind the decision to the current session entries.
	if (signalExitCode !== undefined) return signalExitCode;
	if (printRunId !== undefined) {
		const branch = session.sessionManager.getBranch?.() ?? [];
		const startIndex = branch.findIndex((entry) => entry.id === printRunId);
		const reversedEntries = startIndex < 0 ? [] : branch.slice(startIndex + 1).reverse();
		const lastEntry = reversedEntries.find((entry) => entry.type === "message");
		const sameAssistant =
			lastEntry?.type === "message" &&
			lastEntry.message.role === "assistant" &&
			(lastEntry.message.stopReason === "stop" ||
				(deferredCapAbort && lastEntry.message.stopReason === "aborted")) &&
			lastEntry.message.timestamp === finalAssistantTimestamp;
		const stopEntry = reversedEntries.find(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.isError === true &&
				typeof entry.message.details === "object" &&
				entry.message.details !== null &&
				(entry.message.details as { vinciBlocked?: unknown }).vinciBlocked === true,
		);
		session.sessionManager.appendCustomEntry?.("vinci-print-exit", {
			schemaVersion: 1,
			printRunId,
			exitCode,
			cause: headlessHintApplied && sameAssistant ? "headless_hint" : "other",
			assistantEntryId: sameAssistant ? lastEntry.id : null,
			harnessStopEntryId: stopEntry?.id ?? null,
		});
	}
	return exitCode;
}
