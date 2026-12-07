import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { afterEach, describe, expect, test, vi } from "vitest";
import { APP_NAME } from "../../../src/config.ts";
import type { SessionManager } from "../../../src/core/session-manager.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";

// Regression for https://github.com/earendil-works/pi/issues/5080
//
// On SIGTERM/SIGHUP the graceful shutdown must emit `session_shutdown`
// (runtimeHost.dispose) BEFORE touching the terminal. Extension teardown such
// as removing a socket does not write to the tty, so it must not be skipped if
// a later terminal-restore write fails on a dead or stalled terminal. The
// interactive quit path (Ctrl+D, /quit) keeps the opposite order to preserve
// the final TUI frame.

type ShutdownThis = {
	isShuttingDown: boolean;
	unregisterSignalHandlers: () => void;
	session?: { discardVinciFreshFollowUp?: () => void };
	runtimeHost: { dispose: () => Promise<void> };
	ui: { terminal: { drainInput: (ms: number) => Promise<void> } };
	themeController: { disableAutoSync: () => void };
	stop: () => void;
	sessionManager: SessionManager;
};

type InteractiveModePrototypeWithShutdown = {
	shutdown(this: ShutdownThis, options?: { fromSignal?: boolean }): Promise<void>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown;
const tempDirs: string[] = [];
const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

class ProcessExitError extends Error {}

function createSessionManager(options: { sessionFile?: string } = {}): SessionManager {
	return {
		isPersisted: () => options.sessionFile !== undefined,
		getSessionFile: () => options.sessionFile,
		getSessionId: () => "test-session",
		getSessionDir: () => "/tmp/pi-sessions",
		usesDefaultSessionDir: () => true,
	} as unknown as SessionManager;
}

function createTempFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-shutdown-resume-hint-"));
	tempDirs.push(dir);
	const file = join(dir, "session.jsonl");
	writeFileSync(file, "\n");
	return file;
}

function setStdoutIsTTY(value: boolean): void {
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value });
}

function restoreStdoutIsTTY(): void {
	if (originalStdoutIsTTY) {
		Object.defineProperty(process.stdout, "isTTY", originalStdoutIsTTY);
	} else {
		Reflect.deleteProperty(process.stdout, "isTTY");
	}
}

function createContext(
	order: string[],
	sessionManager = createSessionManager(),
	session: ShutdownThis["session"] = {
		discardVinciFreshFollowUp: vi.fn(() => {
			order.push("discardFreshFollowUp");
		}),
	},
): ShutdownThis {
	return {
		isShuttingDown: false,
		unregisterSignalHandlers: vi.fn(),
		...(session !== undefined ? { session } : {}),
		runtimeHost: {
			dispose: vi.fn(async () => {
				order.push("dispose");
			}),
		},
		ui: {
			terminal: {
				drainInput: vi.fn(async () => {
					order.push("drainInput");
				}),
			},
		},
		themeController: { disableAutoSync: vi.fn() },
		stop: vi.fn(() => {
			order.push("stop");
		}),
		sessionManager,
	};
}

async function callShutdown(context: ShutdownThis, options?: { fromSignal?: boolean }): Promise<void> {
	try {
		await (interactiveModePrototype as InteractiveModePrototypeWithShutdown).shutdown.call(context, options);
	} catch (error) {
		if (!(error instanceof ProcessExitError)) throw error;
	}
}

describe("InteractiveMode.shutdown ordering (#5080)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		restoreStdoutIsTTY();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("signal-triggered shutdown discards fresh follow-up then emits session_shutdown before terminal writes", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);

		await callShutdown(context, { fromSignal: true });

		expect(order).toEqual(["discardFreshFollowUp", "dispose", "drainInput", "stop"]);
		expect(context.isShuttingDown).toBe(true);
	});

	test("interactive quit discards fresh follow-up and stops the TUI before emitting session_shutdown", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);

		await callShutdown(context);

		expect(order).toEqual(["discardFreshFollowUp", "drainInput", "stop", "dispose"]);
	});

	test("interactive quit prints a resume hint for persisted sessions", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation((() => true) as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const order: string[] = [];
		const context = createContext(order, createSessionManager({ sessionFile: createTempFile() }));

		await callShutdown(context);

		expect(order).toEqual(["discardFreshFollowUp", "drainInput", "stop", "dispose"]);
		expect(stdoutWrite).toHaveBeenCalledWith(
			`${chalk.dim("To resume this session:")} ${APP_NAME} --session test-session\n`,
		);
	});

	test("signal-triggered shutdown does not print a resume hint", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation((() => true) as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const order: string[] = [];
		const context = createContext(order, createSessionManager({ sessionFile: createTempFile() }));

		await callShutdown(context, { fromSignal: true });

		for (const call of stdoutWrite.mock.calls) {
			expect(call[0]).not.toContain("To resume this session:");
		}
	});

	test("re-entrant shutdown is a no-op", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);
		context.isShuttingDown = true;

		await callShutdown(context, { fromSignal: true });

		expect(order).toEqual([]);
		expect(context.runtimeHost.dispose).not.toHaveBeenCalled();
	});

	test.each([
		{ fromSignal: true, expectedOrder: ["dispose", "drainInput", "stop"] },
		{ fromSignal: false, expectedOrder: ["drainInput", "stop", "dispose"] },
	])(
		"shutdown still disposes runtime when discardVinciFreshFollowUp throws (fromSignal=$fromSignal)",
		async ({ fromSignal, expectedOrder }) => {
			const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
				throw new ProcessExitError();
			}) as typeof process.exit);
			const stderrWrites: string[] = [];
			vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
				stderrWrites.push(String(chunk));
				return true;
			}) as typeof process.stderr.write);
			vi.stubEnv("VINCI_DEBUG", "1");

			const order: string[] = [];
			const context = createContext(order, createSessionManager(), {
				discardVinciFreshFollowUp: vi.fn(() => {
					throw new Error("boom during discard");
				}),
			});

			await callShutdown(context, { fromSignal });

			expect(order).toEqual(expectedOrder);
			expect(context.runtimeHost.dispose).toHaveBeenCalledOnce();
			expect(exitSpy).toHaveBeenCalledWith(0);
			expect(stderrWrites.join("")).toContain(
				`discardVinciFreshFollowUp during shutdown failed: ${JSON.stringify("boom during discard")}`,
			);
		},
	);

	test.each([
		{ fromSignal: true, expectedOrder: ["dispose", "drainInput", "stop"] },
		{ fromSignal: false, expectedOrder: ["drainInput", "stop", "dispose"] },
	])(
		"shutdown still disposes runtime when discardVinciFreshFollowUp throws null-prototype error under VINCI_DEBUG=1 (fromSignal=$fromSignal)",
		async ({ fromSignal, expectedOrder }) => {
			const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
				throw new ProcessExitError();
			}) as typeof process.exit);
			vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
			vi.stubEnv("VINCI_DEBUG", "1");
			try {
				const order: string[] = [];
				const context = createContext(order, createSessionManager(), {
					discardVinciFreshFollowUp: vi.fn(() => {
						throw Object.create(null);
					}),
				});

				await callShutdown(context, { fromSignal });

				expect(order).toEqual(expectedOrder);
				expect(context.runtimeHost.dispose).toHaveBeenCalledOnce();
				expect(exitSpy).toHaveBeenCalledWith(0);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	test("shutdown debug diagnostic formats multi-line error reasons on a single stderr line", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stderrWrites: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderrWrites.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		vi.stubEnv("VINCI_DEBUG", "1");
		try {
			const order: string[] = [];
			const context = createContext(order, createSessionManager(), {
				discardVinciFreshFollowUp: vi.fn(() => {
					throw new Error("line1\nline2");
				}),
			});

			await callShutdown(context, { fromSignal: true });

			expect(order).toEqual(["dispose", "drainInput", "stop"]);
			expect(context.runtimeHost.dispose).toHaveBeenCalledOnce();
			expect(exitSpy).toHaveBeenCalledWith(0);
			const output = stderrWrites.join("");
			expect(output).toBe(
				`[vinci-debug] discardVinciFreshFollowUp during shutdown failed: ${JSON.stringify("line1\nline2")}\n`,
			);
			expect(output.trimEnd().split("\n")).toHaveLength(1);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("shutdown still disposes runtime when stderr.write throws during VINCI_DEBUG=1 diagnostic", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		vi.spyOn(process.stderr, "write").mockImplementation((() => {
			throw new Error("stderr broken");
		}) as typeof process.stderr.write);
		vi.stubEnv("VINCI_DEBUG", "1");
		try {
			const order: string[] = [];
			const context = createContext(order, createSessionManager(), {
				discardVinciFreshFollowUp: vi.fn(() => {
					throw new Error("boom during discard");
				}),
			});

			await callShutdown(context, { fromSignal: true });

			expect(order).toEqual(["dispose", "drainInput", "stop"]);
			expect(context.runtimeHost.dispose).toHaveBeenCalledOnce();
			expect(exitSpy).toHaveBeenCalledWith(0);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test.each([
		{ label: "session lacks discardVinciFreshFollowUp", session: {} as ShutdownThis["session"] },
		{ label: "session is missing", session: undefined },
	])("shutdown still disposes runtime when $label", async ({ session }) => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);

		const signalOrder: string[] = [];
		const signalContext: ShutdownThis = {
			...createContext(signalOrder),
			session,
		};
		await callShutdown(signalContext, { fromSignal: true });
		expect(signalOrder).toEqual(["dispose", "drainInput", "stop"]);
		expect(signalContext.runtimeHost.dispose).toHaveBeenCalledOnce();

		const quitOrder: string[] = [];
		const quitContext: ShutdownThis = {
			...createContext(quitOrder),
			session,
		};
		await callShutdown(quitContext);
		expect(quitOrder).toEqual(["drainInput", "stop", "dispose"]);
		expect(quitContext.runtimeHost.dispose).toHaveBeenCalledOnce();
		expect(exitSpy).toHaveBeenCalledTimes(2);
	});
});
