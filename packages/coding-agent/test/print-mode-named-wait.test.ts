// CLI-160: a named wait of up to five minutes must not end a `vinci -p` run at the three-minute limit for a silent provider.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import registerProvider from "../../../vinci/extensions/vinci-provider.ts";
import type { ExtensionBindings } from "../src/core/agent-session.ts";
import { runPrintMode, setPrintModeTerminatingForTest } from "../src/modes/print-mode.ts";

const BUSY = '429: {"message":"Too many requests.","type":"rate_limit_error","code":"rate_limited"}';

describe("print mode and a named wait", () => {
	let lines: string[];
	let exit: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_PRESTREAM_TIMEOUT_MS", "");
		lines = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			lines.push(String(chunk));
			return true;
		});
		exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	});
	afterEach(() => {
		setPrintModeTerminatingForTest(false);
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	/** Runs print mode; `prompt` stands for the model request and gets the notices' way out. */
	function start(prompt: (notify: NonNullable<ExtensionBindings["headlessNotify"]>) => Promise<void>) {
		let bindings: ExtensionBindings | undefined;
		const session = {
			sessionManager: { getHeader: () => undefined },
			agent: { waitForIdle: async () => {} },
			state: {
				messages: [
					{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 1 },
				],
			},
			extensionRunner: { hasHandlers: () => false, emit: async () => {}, getHeadlessExitHint: () => undefined },
			bindExtensions: async (given: ExtensionBindings) => {
				bindings = given;
			},
			subscribe: () => () => {},
			prompt: () => prompt((text, type) => bindings?.headlessNotify?.(text, type)),
			reload: async () => {},
		};
		const runtime = { session, dispose: async () => {}, setRebindSession() {} };
		return runPrintMode(runtime as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			initialMessage: "hi",
		});
	}

	it("waits out 240 seconds and then sends the second request", async () => {
		type Handler = (event: object, ctx: object) => unknown;
		const handlers = new Map<string, Handler>();
		registerProvider({
			registerProvider() {},
			on: (name: string, handler: Handler) => handlers.set(name, handler),
		} as never);
		let sent = false;
		const done = start(async (notify) => {
			const ctx = {
				model: { provider: "vinci", id: "forte" },
				sessionManager: { getSessionId: () => "named-wait" },
				hasUI: false,
				signal: new AbortController().signal,
				ui: { notify },
			};
			await handlers.get("after_provider_response")?.({ status: 429, headers: { "retry-after": "240" } }, ctx);
			const message = {
				role: "assistant",
				stopReason: "error",
				provider: "vinci",
				model: "forte",
				errorMessage: BUSY,
			};
			await handlers.get("message_end")?.({ message }, ctx);
			await handlers.get("before_provider_request")?.({ payload: { model: "forte", messages: [] } }, ctx);
			sent = true;
		});
		await vi.advanceTimersByTimeAsync(239_999);
		expect(exit, "the run was stopped in the middle of the wait").not.toHaveBeenCalled();
		expect(sent).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toBe(true);
		expect(await done).toBe(0);
		expect(lines.filter((line) => line.includes("Vinci is busy"))).toEqual(
			[240, 180, 120, 60].map((left) => `[info] Vinci is busy. Trying again in ${left} s.\n`),
		);
	});

	it("control: a provider that is really silent is still stopped at 180 seconds", async () => {
		void start(() => new Promise(() => {}));
		await vi.advanceTimersByTimeAsync(179_999);
		expect(exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(exit).toHaveBeenCalledWith(1);
	});
});
