import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Container, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { spawn } from "child_process";
import { type Static, Type } from "typebox";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import { truncateToVisualLines } from "../../modes/interactive/components/visual-truncate.ts";
import { theme } from "../../modes/interactive/theme/theme.ts";
import { waitForChildProcess } from "../../utils/child-process.ts";
import { formatDuration } from "../../utils/format-duration.ts";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { vinciMaskEnabled, vinciMaskSecrets } from "../vinci-mask-secrets.ts";
import {
	type VinciSandboxDenialReason,
	VinciSandboxGrantError,
	type VinciSandboxInvocation,
	vinciSandboxChildEnv,
	vinciSandboxEnabled,
	vinciSandboxPlan,
	vinciStartSeatbeltMonitor,
} from "../vinci-sandbox.ts";
import { OutputAccumulator } from "./output-accumulator.ts";
import { getTextOutput, invalidArgText, str } from "./render-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});

export type BashToolInput = Static<typeof bashSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	sandboxDenied?: boolean;
	sandboxDenialReason?: VinciSandboxDenialReason;
	hasStdout?: boolean;
	/** Observed completion only; no command text or child environment is retained here. */
	execution?: {
		exitCode: number | null;
		cwd: string;
		originalCommand: boolean;
		nonOriginalReasons: ("operations" | "commandPrefix" | "spawnHook" | "shellPath")[];
	};
}

/** Error carrying structured tool details across the tool throws caught by agent-loop. */
export class BashExecutionError extends Error {
	readonly details?: BashToolDetails;

	constructor(message: string, details?: BashToolDetails) {
		super(message);
		this.name = "BashExecutionError";
		this.details = details;
	}
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to exit code (null if killed) and optional sandbox denial status
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
			sandbox?: VinciSandboxInvocation;
		},
	) => Promise<{
		exitCode: number | null;
		sandboxDenied?: boolean;
		sandboxDenialReason?: VinciSandboxDenialReason;
	}>;
}

const localExecHasStdout = new WeakMap<object, boolean>();

/**
 * Create bash operations using pi's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want pi's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(options?: { shellPath?: string }): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env, sandbox }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			// The wrapper must start without ambient shell startup hooks. User command setup belongs
			// inside commandPrefix/spawnHook, where the native policy applies before it executes.
			const shellConfig = getShellConfig(vinciSandboxEnabled() ? undefined : options?.shellPath);
			const shellArgs =
				vinciSandboxEnabled() && /(?:^|\/)bash$/.test(shellConfig.shell)
					? ["--noprofile", "--norc", "-p", ...shellConfig.args]
					: shellConfig.args;
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
			}

			const seatbeltMonitor =
				sandbox?.backend === "seatbelt" && sandbox.denialMarker
					? vinciStartSeatbeltMonitor(sandbox.denialMarker)
					: undefined;
			const trackStartupPipe = Boolean(sandbox?.startupToken);
			const commandFromStdin = shellConfig.commandTransport === "stdin";
			let child: ReturnType<typeof spawn> | undefined;
			let startupPipe: (NodeJS.ReadableStream & { destroy?: () => void }) | null = null;
			const onStartupData = (chunk: Buffer) => {
				if (startupOutput.length < 128)
					startupOutput += chunk.toString("utf8").slice(0, 128 - startupOutput.length);
			};
			let startupOutput = "";
			let startupPipeEnded = !trackStartupPipe;
			const onStartupEnd = () => {
				startupPipeEnded = true;
			};
			let timedOut = false;
			let timeoutHandle: NodeJS.Timeout | undefined;
			const onAbort = () => {
				if (child?.pid) killProcessTree(child.pid);
			};

			try {
				await seatbeltMonitor?.waitReady();
				if (signal?.aborted) {
					throw new Error("aborted");
				}
				const stdio: Array<"pipe" | "ignore"> = [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"];
				if (trackStartupPipe) stdio.push("pipe");
				child = spawn(shellConfig.shell, commandFromStdin ? shellArgs : [...shellArgs, command], {
					cwd,
					detached: process.platform !== "win32",
					env: vinciSandboxChildEnv(env ?? getShellEnv(), env === undefined),
					stdio,
					windowsHide: true,
				});
				startupPipe = trackStartupPipe
					? (child.stdio[3] as (NodeJS.ReadableStream & { destroy?: () => void }) | null)
					: null;
				startupPipeEnded = startupPipe === null;
				if (startupPipe) {
					startupPipe.on("data", onStartupData);
					startupPipe.on("end", onStartupEnd);
					startupPipe.on("close", onStartupEnd);
					startupPipe.on("error", onStartupEnd);
				}
				if (commandFromStdin) {
					child.stdin?.on("error", () => {});
					child.stdin?.end(command);
				}
				if (child.pid) trackDetachedChildPid(child.pid);

				// Set timeout if provided.
				if (timeoutMs !== undefined) {
					timeoutHandle = setTimeout(() => {
						timedOut = true;
						if (child?.pid) killProcessTree(child.pid);
					}, timeoutMs);
				}
				// Stream stdout and stderr, tracking whether stdout carried any non-whitespace output.
				let sawStdoutText = false;
				child.stdout?.on("data", (chunk: Buffer) => {
					if (!sawStdoutText && /\S/.test(chunk.toString("utf8"))) {
						sawStdoutText = true;
					}
					onData(chunk);
				});
				child.stderr?.on("data", onData);
				// Handle abort signal by killing the entire process tree.
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				// Handle shell spawn errors and wait for the process to terminate without hanging
				// on inherited stdio handles held by detached descendants.
				const exitCode = await waitForChildProcess(child);
				if (startupPipe && !startupPipeEnded) {
					await new Promise<void>((resolvePipe) => {
						const settleTimer = setTimeout(resolvePipe, 50);
						const finish = () => {
							clearTimeout(settleTimer);
							resolvePipe();
						};
						startupPipe?.once("end", finish);
						startupPipe?.once("close", finish);
						startupPipe?.once("error", finish);
					});
				}
				if (signal?.aborted) {
					throw new Error("aborted");
				}
				if (timedOut) {
					throw new Error(`timeout:${timeout}`);
				}
				if (exitCode !== 0 && exitCode !== null) {
					if (sandbox?.startupToken && startupOutput.trim() !== sandbox.startupToken) {
						seatbeltMonitor?.stop();
						const result = { exitCode, sandboxDenied: true, sandboxDenialReason: "startup" as const };
						localExecHasStdout.set(result, sawStdoutText);
						return result;
					}
					if (seatbeltMonitor) {
						const result = { exitCode, ...(await seatbeltMonitor.finish(true)) };
						localExecHasStdout.set(result, sawStdoutText);
						return result;
					}
				}
				seatbeltMonitor?.stop();
				const result = { exitCode };
				localExecHasStdout.set(result, sawStdoutText);
				return result;
			} finally {
				seatbeltMonitor?.stop();
				if (startupPipe) {
					startupPipe.removeListener("data", onStartupData);
					startupPipe.removeListener("end", onStartupEnd);
					startupPipe.removeListener("close", onStartupEnd);
					startupPipe.removeListener("error", onStartupEnd);
					startupPipe.destroy?.();
				}
				if (child?.pid) untrackDetachedChildPid(child.pid);
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
			}
		},
	};
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	sandbox?: VinciSandboxInvocation;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook?: BashSpawnHook,
	shellPath?: string,
	trackSandbox = true,
): BashSpawnContext {
	const shellEnv = vinciSandboxChildEnv(getShellEnv());
	const baseContext: BashSpawnContext = { command, cwd, env: shellEnv };
	const hooked = spawnHook ? spawnHook(baseContext) : baseContext;
	// VINCI_CODE: confine the command's filesystem writes to the workspace via an OS sandbox — an
	// enforcement layer independent of the attention-dependent permission guards. Applied AFTER any
	// spawnHook (so command prefixes are inside the sandbox too). Missing backends fail closed.
	// Grant validation reads the parent environment; no signing material reaches the local child.
	const plan = vinciSandboxPlan(hooked.command, hooked.cwd, shellPath, {
		trackStartup: trackSandbox,
		trackDenials: trackSandbox,
	});
	// Trusted extensions may deliberately deliver credentials through spawnHook. Preserve those,
	// while always stripping startup hooks and grant controls even when a hook reintroduces them.
	return { ...hooked, command: plan.command, env: vinciSandboxChildEnv(hooked.env, false), sandbox: plan };
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
}

const BASH_PREVIEW_LINES = 5;
const BASH_UPDATE_THROTTLE_MS = 100;

type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

type BashResultRenderState = {
	cachedWidth: number | undefined;
	cachedLines: string[] | undefined;
	cachedSkipped: number | undefined;
};

class BashResultRenderComponent extends Container {
	state: BashResultRenderState = {
		cachedWidth: undefined,
		cachedLines: undefined,
		cachedSkipped: undefined,
	};
}

function formatBashCall(args: { command?: string; timeout?: number } | undefined): string {
	const command = str(args?.command);
	const timeout = args?.timeout as number | undefined;
	const timeoutSuffix = timeout ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";
	const commandDisplay = command === null ? invalidArgText(theme) : command ? command : theme.fg("toolOutput", "...");
	return theme.fg("toolTitle", theme.bold(`$ ${commandDisplay}`)) + timeoutSuffix;
}

function rebuildBashResultRenderComponent(
	component: BashResultRenderComponent,
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: BashToolDetails;
	},
	options: ToolRenderResultOptions,
	showImages: boolean,
	startedAt: number | undefined,
	endedAt: number | undefined,
): void {
	const state = component.state;
	component.clear();

	let output = getTextOutput(result as any, showImages).trim();
	const truncation = result.details?.truncation;
	const fullOutputPath = result.details?.fullOutputPath;
	if (!options.isPartial && truncation?.truncated && fullOutputPath && output.endsWith("]")) {
		const footerStart = output.lastIndexOf("\n\n[");
		if (footerStart !== -1 && output.slice(footerStart).includes(fullOutputPath)) {
			output = output.slice(0, footerStart).trimEnd();
		}
	}

	// [vinci] mask secrets in the on-screen output (a `cat .env` / `printenv` / `grep KEY` would
	// otherwise paint a live key across the screen — the exact shoulder-surf leak the masker exists to
	// stop). Display-only: the model's own copy of the result keeps the real value. No-op unless enabled.
	if (output && vinciMaskEnabled()) {
		output = vinciMaskSecrets(output);
	}

	if (output) {
		const styledOutput = output
			.split("\n")
			.map((line) => theme.fg("toolOutput", line))
			.join("\n");

		if (options.expanded) {
			component.addChild(new Text(`\n${styledOutput}`, 0, 0));
		} else {
			component.addChild({
				render: (width: number) => {
					if (state.cachedLines === undefined || state.cachedWidth !== width) {
						const preview = truncateToVisualLines(styledOutput, BASH_PREVIEW_LINES, width);
						state.cachedLines = preview.visualLines;
						state.cachedSkipped = preview.skippedCount;
						state.cachedWidth = width;
					}
					if (state.cachedSkipped && state.cachedSkipped > 0) {
						const hint =
							theme.fg("muted", `... (${state.cachedSkipped} earlier lines,`) +
							` ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
						return ["", truncateToWidth(hint, width, "..."), ...(state.cachedLines ?? [])];
					}
					return ["", ...(state.cachedLines ?? [])];
				},
				invalidate: () => {
					state.cachedWidth = undefined;
					state.cachedLines = undefined;
					state.cachedSkipped = undefined;
				},
			});
		}
	}

	if (truncation?.truncated || fullOutputPath) {
		const warnings: string[] = [];
		if (fullOutputPath) {
			warnings.push(`Full output: ${fullOutputPath}`);
		}
		if (truncation?.truncated) {
			if (truncation.truncatedBy === "lines") {
				warnings.push(`Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`);
			} else {
				warnings.push(
					`Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`,
				);
			}
		}
		component.addChild(new Text(`\n${theme.fg("warning", `[${warnings.join(". ")}]`)}`, 0, 0));
	}

	if (startedAt !== undefined) {
		const label = options.isPartial ? "Elapsed" : "Took";
		const endTime = endedAt ?? Date.now();
		component.addChild(new Text(`\n${theme.fg("muted", `${label} ${formatDuration(endTime - startedAt)}`)}`, 0, 0));
	}
}

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const spawnHook = options?.spawnHook;
	return {
		name: "bash",
		label: "bash",
		description: `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		parameters: bashSchema,
		async execute(
			_toolCallId,
			{ command, timeout }: { command: string; timeout?: number },
			signal?: AbortSignal,
			onUpdate?,
			_ctx?,
		) {
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			let spawnContext: BashSpawnContext;
			try {
				spawnContext = resolveSpawnContext(
					resolvedCommand,
					cwd,
					spawnHook,
					options?.operations ? undefined : options?.shellPath,
					!options?.operations,
				);
			} catch (err) {
				if (err instanceof VinciSandboxGrantError) {
					throw new BashExecutionError(err.message, {
						sandboxDenied: true,
						sandboxDenialReason: err.reason,
					});
				}
				throw err;
			}
			const output = new OutputAccumulator({ tempFilePrefix: "pi-bash" });
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						fullOutputPath: snapshot.fullOutputPath,
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				await output.closeTempFile();
				return snapshot;
			};

			const formatOutput = (snapshot: Awaited<ReturnType<typeof finishOutput>>, emptyText = "(no output)") => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, fullOutputPath: snapshot.fullOutputPath };
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). Full output: ${snapshot.fullOutputPath}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${snapshot.fullOutputPath}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${snapshot.fullOutputPath}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;

			try {
				let exitCode: number | null;
				let hasStdout: boolean | undefined;
				let sandboxDenied: boolean | undefined;
				let sandboxDenialReason: VinciSandboxDenialReason | undefined;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout,
						env: spawnContext.env,
						sandbox: spawnContext.sandbox,
					});
					exitCode = result.exitCode;
					hasStdout = localExecHasStdout.get(result);
					sandboxDenied = result.sandboxDenied;
					sandboxDenialReason = result.sandboxDenialReason;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						throw new Error(appendStatus(text, `Command timed out after ${timeoutSecs} seconds`));
					}
					throw err;
				}

				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot);
				if (exitCode !== 0 && exitCode !== null) {
					const errorDetails: BashToolDetails | undefined =
						details || sandboxDenied !== undefined || sandboxDenialReason !== undefined
							? {
									...details,
									...(sandboxDenied !== undefined ? { sandboxDenied } : {}),
									...(sandboxDenialReason !== undefined ? { sandboxDenialReason } : {}),
								}
							: undefined;
					throw new BashExecutionError(
						appendStatus(outputText, `Command exited with code ${exitCode}`),
						errorDetails,
					);
				}
				return {
					content: [{ type: "text", text: outputText }],
					details: {
						...details,
						...(hasStdout !== undefined ? { hasStdout } : {}),
						execution: {
							exitCode,
							cwd: spawnContext.cwd,
							// The native sandbox wraps this same command. Extension backends/setup may
							// substitute what ran, so their result cannot attest to the paired tool call.
							originalCommand: !options?.operations && !commandPrefix && !spawnHook && !options?.shellPath,
							nonOriginalReasons: [
								...(options?.operations ? ["operations" as const] : []),
								...(commandPrefix ? ["commandPrefix" as const] : []),
								...(spawnHook ? ["spawnHook" as const] : []),
								...(options?.shellPath ? ["shellPath" as const] : []),
							],
						},
					},
				};
			} finally {
				clearUpdateTimer();
			}
		},
		renderCall(args, _theme, context) {
			const state = context.state;
			if (context.executionStarted && state.startedAt === undefined) {
				state.startedAt = Date.now();
				state.endedAt = undefined;
			}
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(formatBashCall(args));
			return text;
		},
		renderResult(result, options, _theme, context) {
			const state = context.state;
			if (state.startedAt !== undefined && options.isPartial && !state.interval) {
				state.interval = setInterval(() => context.invalidate(), 1000);
			}
			if (!options.isPartial || context.isError) {
				state.endedAt ??= Date.now();
				if (state.interval) {
					clearInterval(state.interval);
					state.interval = undefined;
				}
			}
			const component =
				(context.lastComponent as BashResultRenderComponent | undefined) ?? new BashResultRenderComponent();
			rebuildBashResultRenderComponent(
				component,
				result as any,
				options,
				context.showImages,
				state.startedAt,
				state.endedAt,
			);
			component.invalidate();
			return component;
		},
	};
}

export function createBashTool(cwd: string, options?: BashToolOptions): AgentTool<typeof bashSchema> {
	return wrapToolDefinition(createBashToolDefinition(cwd, options));
}
