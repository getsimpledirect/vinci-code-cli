import { type AssistantMessage, createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateBranchSummary } from "../../src/core/compaction/index.ts";
import { createHarness, type Harness } from "./harness.ts";

// CLI-156: a fixed reply of the gateway must never replace the conversation as its summary.
const NOT_A_SUMMARY = [
	["a refusal", 'Model auto can\'t run code. Use model "forte" to run it.'],
	["a withheld answer", "I can't help with that request."],
	["an empty answer", ""],
] as const;
const USABLE = [
	["the headings asked for", "## Goal\nFix the date parser."],
	["translated headings", "## Ziel\nDen Datumsparser reparieren."],
	["bold titles", "**Goal**: fix the date parser."],
] as const;

type Internals = {
	_checkCompaction: (message: AssistantMessage, skipAbortedCheck?: boolean) => Promise<boolean>;
	_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
	_vinciThresholdCompacted: boolean;
};

const usage = (totalTokens: number) => ({
	input: totalTokens,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

describe("CLI-156: only a usable summary replaces the conversation", () => {
	const harnesses: Harness[] = [];
	beforeEach(() => {
		vi.stubEnv("VINCI_CODE", "1");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function session(reply: string) {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const now = Date.now();
		harness.sessionManager.appendMessage({ role: "user", content: "run the python script", timestamp: now - 1000 });
		const model = harness.getModel();
		const answer: AssistantMessage = {
			...fauxAssistantMessage("done", { timestamp: now - 500 }),
			api: model.api,
			provider: model.provider,
			model: model.id,
			// Over the threshold but still inside the window: more than the window takes the overflow path.
			usage: usage(model.contextWindow - 1),
		};
		harness.sessionManager.appendMessage(answer);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		let calls = 0;
		harness.session.agent.streamFn = (used) => {
			calls++;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const message = { ...fauxAssistantMessage(reply), api: used.api, provider: used.provider, model: used.id };
				stream.push({ type: "done", reason: "stop", message: { ...message, usage: usage(10) } });
			});
			return stream;
		};
		const before = JSON.stringify(harness.session.agent.state.messages);
		return {
			harness,
			answer,
			internals: harness.session as unknown as Internals,
			calls: () => calls,
			unchanged: () => JSON.stringify(harness.session.agent.state.messages) === before,
			reason: () => harness.eventsOfType("compaction_end").at(-1)?.reason,
			stored: () => harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction").length,
		};
	}

	for (const [name, reply] of NOT_A_SUMMARY) {
		it(`/compact with ${name} changes nothing and says so`, async () => {
			const s = await session(reply);
			await expect(s.harness.session.compact()).rejects.toThrow("no usable summary came back");
			expect(s.calls(), "the summary was really asked for").toBe(1);
			expect(s.stored()).toBe(0);
			expect(s.unchanged()).toBe(true);
			expect(s.harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toContain("/new");
		});

		it(`the automatic one with ${name} changes nothing and sends no paid "continue"`, async () => {
			const s = await session(reply);
			expect(await s.internals._checkCompaction(s.answer)).toBe(false);
			expect(s.calls(), "the summary was really asked for").toBe(1);
			expect(s.stored()).toBe(0);
			expect(s.unchanged()).toBe(true);
			expect(s.reason()).toBe("threshold");
			expect(s.internals._vinciThresholdCompacted).toBe(false);
		});
	}

	for (const [name, reply] of USABLE) {
		it(`control: ${name} are stored`, async () => {
			const s = await session(reply);
			expect((await s.harness.session.compact()).summary).toContain(reply);
			expect(s.stored()).toBe(1);
		});
	}

	it("control: after a stored automatic summary the turn still goes on by itself", async () => {
		const s = await session(USABLE[0][1]);
		await s.internals._checkCompaction(s.answer);
		expect(s.stored()).toBe(1);
		expect(s.reason()).toBe("threshold");
		expect(s.internals._vinciThresholdCompacted).toBe(true);
	});

	/** One prompt through the public loop. Request 1 fills the window, request 2 is the summary, the rest are short answers. */
	async function promptLoop(onSummary: (harness: Harness) => "stored" | "stopped", cancel = false) {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: cancel ? [(pi) => pi.on("session_before_compact", () => ({ cancel: true }))] : undefined,
		});
		harnesses.push(harness);
		const window = harness.getModel().contextWindow;
		const requests: string[] = [];
		harness.session.agent.streamFn = (used) => {
			const kind = requests.length === 0 ? "answer" : harness.session.isCompacting ? "summary" : "continue";
			requests.push(kind);
			const stream = createAssistantMessageEventStream();
			const base = { api: used.api, provider: used.provider, model: used.id };
			queueMicrotask(() => {
				if (kind === "summary" && onSummary(harness) === "stopped") {
					const message = {
						...fauxAssistantMessage(""),
						...base,
						stopReason: "aborted" as const,
						usage: usage(0),
					};
					stream.push({ type: "error", reason: "aborted", error: message });
					return;
				}
				const text = kind === "summary" ? USABLE[0][1] : "done";
				const message = {
					...fauxAssistantMessage(text),
					...base,
					usage: usage(kind === "answer" ? window - 1 : 10),
				};
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};
		await harness.session.prompt("run the python script");
		return { requests, ends: harness.eventsOfType("compaction_end") };
	}

	it("Esc during the automatic summary: no paid request goes out after it", async () => {
		const { requests, ends } = await promptLoop((harness) => {
			harness.session.abortCompaction();
			return "stopped";
		});
		expect(requests).toEqual(["answer", "summary"]);
		expect(ends.map((end) => [end.reason, end.aborted])).toEqual([["threshold", true]]);
	});

	it("an extension that cancels the shortening: no paid request goes out after it", async () => {
		const { requests, ends } = await promptLoop(() => "stored", true);
		expect(requests).toEqual(["answer"]);
		expect(ends.map((end) => [end.reason, end.aborted])).toEqual([["threshold", true]]);
	});

	it("control: a good automatic summary is followed by exactly one request", async () => {
		const { requests, ends } = await promptLoop(() => "stored");
		expect(requests).toEqual(["answer", "summary", "continue"]);
		expect(ends.map((end) => [end.reason, end.aborted])).toEqual([["threshold", false]]);
	});

	it("a branch summary is checked too, but not when the user's own format replaced ours", async () => {
		const s = await session(NOT_A_SUMMARY[0][1]);
		const options = {
			model: s.harness.getModel(),
			apiKey: "faux",
			signal: new AbortController().signal,
			streamFn: s.harness.session.agent.streamFn,
		};
		const entries = s.harness.sessionManager.getEntries();
		expect((await generateBranchSummary(entries, options)).error).toContain("No usable summary came back");
		const own = { ...options, customInstructions: "One sentence.", replaceInstructions: true };
		expect((await generateBranchSummary(entries, own)).summary).toContain(NOT_A_SUMMARY[0][1]);
	});
});
