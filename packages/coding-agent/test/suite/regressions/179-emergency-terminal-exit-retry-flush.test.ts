import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { ModelRegistry } from "../../../src/core/model-registry.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import type { ExtensionFactory } from "../../../src/index.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";

class EmergencyExitSentinel extends Error {
	readonly code: number | string | null | undefined;
	constructor(code: number | string | null | undefined) {
		super(`process.exit(${String(code)})`);
		this.code = code;
	}
}

describe("regression #179: emergency terminal exit held-retry flush", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createRetryRuntime(
		extensionFactory: ExtensionFactory,
		options?: { maxRetries?: number; baseDelayMs?: number },
	) {
		const tempDir = join(tmpdir(), `pi-179-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const sessionDir = join(tempDir, "sessions");
		mkdirSync(sessionDir, { recursive: true });

		const fauxApi = `faux:emergency-exit-${Math.random()
			.toString(36)
			.replace(/[^a-z]/g, "")
			.slice(0, 8)}`;
		const faux = registerFauxProvider({
			api: fauxApi,
			models: [{ id: "faux-1", reasoning: false }],
		});
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." })]);

		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const settingsManager = SettingsManager.inMemory({
			retry: {
				enabled: true,
				maxRetries: options?.maxRetries ?? 2,
				baseDelayMs: options?.baseDelayMs ?? 60_000,
			},
			compaction: { enabled: false },
		});

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settingsManager,
				resourceLoaderOptions: {
					extensionFactories: [extensionFactory],
					noExtensions: true,
					noContextFiles: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};

		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir, sessionDir),
		});

		cleanups.push(async () => {
			runtime.session.abortRetry();
			await runtime.dispose();
			faux.unregister();
			rmSync(tempDir, { recursive: true, force: true });
		});

		return { tempDir, runtime, fauxApi };
	}

	async function promptIntoRetryBackoff(runtime: Awaited<ReturnType<typeof createRetryRuntime>>["runtime"]) {
		let enteredRetry = false;
		const unsubscribe = runtime.session.subscribe((event) => {
			if (event.type === "auto_retry_start") {
				enteredRetry = true;
			}
		});
		const prompting = runtime.session.prompt("Complete task");
		try {
			await vi.waitFor(() => {
				expect(enteredRetry).toBe(true);
			});
		} finally {
			unsubscribe();
		}
		return { prompting };
	}

	it("flushes held retry outcome synchronously to disk with zero terminal output on emergencyTerminalExit", async () => {
		let normalAgentEndCalls = 0;
		let flushCalls = 0;
		let seenHasUI: boolean | undefined;
		let seenWillRetry: boolean | undefined;
		let seenMessages = 0;
		const emittedSessionEvents: string[] = [];

		const { runtime, fauxApi } = await createRetryRuntime((pi) => {
			pi.on("agent_end", (event) => {
				if (!event.willRetry) {
					normalAgentEndCalls++;
					process.stdout.write("UNEXPECTED_NORMAL_AGENT_END\n");
				}
			});
			pi.on("agent_end_emergency_flush", (event, ctx) => {
				flushCalls++;
				seenHasUI = ctx.hasUI;
				seenWillRetry = event.willRetry;
				seenMessages = event.messages.length;
				ctx.ui.notify("should not write to terminal", "error");
				ctx.ui.setWidget("emergency-widget", ["should not paint"]);
				ctx.shutdown();
				ctx.abort();
				ctx.compact();
				pi.appendEntry("emergency-retry-outcome", {
					state: "BLOCKED",
					reason: "Connection error.",
					messages: event.messages.length,
				});
			});
		});

		const terminal = new VirtualTerminal(80, 24);
		const mode = new InteractiveMode(runtime, { terminal, manageProcessSignals: false });
		cleanups.push(() => {
			mode.stop();
		});
		await mode.init();
		// InteractiveMode.init() calls modelRegistry.refresh(), which resets API providers.
		const postInitFaux = registerFauxProvider({
			api: fauxApi,
			models: [{ id: "faux-1", reasoning: false }],
		});
		postInitFaux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." })]);
		cleanups.push(() => {
			postInitFaux.unregister();
		});
		runtime.session.subscribe((event) => {
			emittedSessionEvents.push(event.type);
		});

		const { prompting } = await promptIntoRetryBackoff(runtime);
		emittedSessionEvents.length = 0;

		const stdoutWrites: string[] = [];
		const stderrWrites: string[] = [];
		const terminalWrites: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
			stdoutWrites.push(String(chunk));
			return true;
		}) as typeof process.stdout.write);
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderrWrites.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		vi.spyOn(terminal, "write").mockImplementation((data: string) => {
			terminalWrites.push(data);
		});
		const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number | string | null) => {
			throw new EmergencyExitSentinel(code);
		}) as typeof process.exit);

		let caught: unknown;
		try {
			(mode as unknown as { emergencyTerminalExit(): never }).emergencyTerminalExit();
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(EmergencyExitSentinel);
		expect((caught as EmergencyExitSentinel).code).toBe(129);
		expect(exitSpy).toHaveBeenCalledWith(129);
		expect(flushCalls).toBe(1);
		expect(normalAgentEndCalls).toBe(0);
		expect(seenHasUI).toBe(false);
		expect(seenWillRetry).toBe(false);
		expect(seenMessages).toBeGreaterThan(0);
		expect(stdoutWrites).toEqual([]);
		expect(stderrWrites).toEqual([]);
		expect(terminalWrites).toEqual([]);
		expect(emittedSessionEvents).toEqual([]);

		// Repeated flush must be a no-op so re-entrant emergency exits never duplicate records.
		expect(runtime.session.flushHeldRetryOutcomeSync()).toBe(false);

		const sessionFile = runtime.session.sessionManager.getSessionFile();
		expect(sessionFile).toBeTruthy();
		const persistedEntries = readFileSync(sessionFile!, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { type: string; customType?: string; data?: Record<string, unknown> })
			.filter((entry) => entry.type === "custom" && entry.customType === "emergency-retry-outcome");

		expect(persistedEntries).toHaveLength(1);
		expect(persistedEntries[0]?.data).toMatchObject({
			state: "BLOCKED",
			reason: "Connection error.",
		});

		await prompting.catch(() => {});
	});

	it("swallows handler errors without emitError and enforces the bounded handler deadline", async () => {
		const order: string[] = [];
		const runnerErrors: unknown[] = [];

		const { runtime } = await createRetryRuntime((pi) => {
			pi.on("agent_end_emergency_flush", () => {
				order.push("throwing-handler");
				throw new Error("boom during emergency flush");
			});
			pi.on("agent_end_emergency_flush", () => {
				order.push("second-handler");
			});
			pi.on("agent_end_emergency_flush", () => {
				order.push("third-handler");
			});
		});

		await runtime.session.bindExtensions({});
		runtime.session.extensionRunner.onError((err) => {
			runnerErrors.push(err);
		});

		// Without a held retry, flushHeldRetryOutcomeSync returns false immediately.
		expect(runtime.session.flushHeldRetryOutcomeSync()).toBe(false);

		const { prompting: firstPrompt } = await promptIntoRetryBackoff(runtime);
		expect(runtime.session.flushHeldRetryOutcomeSync(500)).toBe(true);
		expect(order).toEqual(["throwing-handler", "second-handler", "third-handler"]);
		expect(runnerErrors).toEqual([]);
		await firstPrompt.catch(() => {});

		// Now verify subsequent handlers are skipped once deadlineMs is exceeded.
		order.length = 0;
		runtime.session.abortRetry();
		const { runtime: secondRuntime } = await createRetryRuntime((pi) => {
			pi.on("agent_end_emergency_flush", () => {
				order.push("slow-first-handler");
				const stopAt = Date.now() + 15;
				while (Date.now() < stopAt) {
					// Exceed budgetMs = 2 before second handler runs.
				}
			});
			pi.on("agent_end_emergency_flush", () => {
				order.push("skipped-after-deadline");
			});
		});
		await secondRuntime.session.bindExtensions({});
		const { prompting: secondPrompt } = await promptIntoRetryBackoff(secondRuntime);
		expect(secondRuntime.session.flushHeldRetryOutcomeSync(2)).toBe(true);
		expect(order).toEqual(["slow-first-handler"]);
		await secondPrompt.catch(() => {});
	});

	it("skips emitEmergencyHeldRetryFlushSync once the runner is invalidated", async () => {
		let flushCalls = 0;
		const { runtime } = await createRetryRuntime((pi) => {
			pi.on("agent_end_emergency_flush", () => {
				flushCalls++;
			});
		});

		runtime.session.extensionRunner.invalidate("stale runner");
		runtime.session.extensionRunner.emitEmergencyHeldRetryFlushSync({
			type: "agent_end_emergency_flush",
			messages: [],
			willRetry: false,
			deadlineMs: Date.now() + 500,
		});
		expect(flushCalls).toBe(0);
	});
});
