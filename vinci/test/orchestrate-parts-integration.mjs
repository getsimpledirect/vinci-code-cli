import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createJiti } from "jiti/static";

const here = dirname(fileURLToPath(import.meta.url));
const loader = createJiti(import.meta.url, { moduleCache: false, tryNative: false });
const orchestrate = await loader.import(resolve(here, "../extensions/vinci-orchestrate.ts"), { default: false });
const stops = await loader.import(resolve(here, "../extensions/lib/hard-stop.ts"), { default: false });

const BALANCE_402 = '402: {"error":{"code":"balance_exhausted","message":"Your Vinci balance is exhausted."}}';
const COST_CEILING_402 = '402: {"error":{"code":"request_too_large","message":"The request is above the ceiling."}}';
const KEY = `sk-${"A1b2C3d4E5f6G7h8".repeat(3)}`; // made up

// CLI-150: however a split task ends, the text of its finished parts is in the result, and one refused part or
// review does not end the others.
{
	const faux = registerFauxProvider({ api: "faux:orchestrate-keep", provider: "vinci", models: [{ id: "forte" }] });
	const keepTaskId = "orchestrate-keep-test";
	const refused = (message) => ({ ...fauxAssistantMessage(""), stopReason: "error", errorMessage: message });
	const timedOut = {
		...fauxAssistantMessage(""),
		stopReason: "error",
		errorCode: "timeout",
		errorMessage: "The request exceeded the 120 second limit. Use a shorter max_tokens or retry later.",
	};
	const NO_CREDIT = /BLOCKED: budget — Vinci credits are exhausted\./;
	let tool;
	let command;
	orchestrate.default({ registerTool(definition) { tool = definition; }, registerCommand(_name, definition) { command = definition; } });
	const notices = [];
	const ctx = {
		mode: "tui",
		ui: { notify: (text) => notices.push(text) },
		cwd: resolve(here, "../.."),
		model: faux.getModel("forte"),
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "faux-key" }), find: () => undefined },
		sessionManager: { getSessionId: () => keepTaskId },
	};
	const NAMES = ["Alpha", "Beta", "Gamma"];
	// `replies` maps a step ("Beta" worker, "review Beta", "summary") to its answer; every other step succeeds.
	const prepare = (replies, onStep = () => {}) => {
		const counts = { worker: 0, review: 0, summary: 0 };
		const step = async (context) => {
			const system = context.systemPrompt ?? "";
			const user = JSON.stringify(context.messages.at(-1).content);
			if (system.startsWith("You are Vinci's planner")) return fauxAssistantMessage(NAMES.map((name, i) => `${i + 1}. ${name} part`).join("\n"));
			const name = NAMES.find((candidate) => user.includes(`${system.startsWith("You are a strict") ? "PART" : "YOUR PART"}: ${candidate} part`));
			const kind = system.startsWith("You are one focused sub-agent") ? "worker" : system.startsWith("You are a strict reviewer") ? "review" : "summary";
			counts[kind]++;
			const key = kind === "worker" ? name : kind === "review" ? `review ${name}` : "summary";
			await onStep(key);
			return replies[key] ?? fauxAssistantMessage(kind === "worker" ? `FINISHED-${name}` : kind === "review" ? "PASS\nok" : "SUMMARY ALL");
		};
		faux.setResponses(Array.from({ length: 40 }, () => step));
		return counts;
	};
	const kept = (text) => NAMES.filter((name) => text.includes(`FINISHED-${name}`));
	const run = async (replies, onStep, signal) => {
		const counts = prepare(replies, onStep);
		const result = await tool.execute("split", { task: "Do Alpha, Beta and Gamma" }, signal, undefined, ctx);
		const stop = stops.getVinciHardStop(keepTaskId);
		stops.clearVinciHardStop(keepTaskId);
		return { counts, text: result.content[0].text, details: result.details, stop };
	};
	try {
		// Control: a combined result is not followed by the parts again.
		const combined = await run({});
		assert.match(combined.text, /^SUMMARY ALL/);
		assert.deepEqual(kept(combined.text), []);
		assert.equal(combined.stop, undefined);

		const empty = fauxAssistantMessage("  \n");
		const nothing = await run({ Alpha: empty, Beta: empty, Gamma: empty, summary: empty });
		assert.equal(nothing.counts.summary, 1, "the summary was asked for");
		assert.match(nothing.text, /The parts could not be combined, and no part produced a result\./);
		assert.doesNotMatch(nothing.text, /shown as produced|Finished parts, not combined/);

		const summaryRefused = await run({ summary: refused(BALANCE_402) });
		assert.deepEqual(kept(summaryRefused.text), NAMES, "summary refused: every finished part is kept");
		assert.match(summaryRefused.text, /^NOT FINISHED: /);
		assert.match(summaryRefused.text, NO_CREDIT);
		assert.match(summaryRefused.text, /### Part 1: Alpha part\nReview: passed\n\nFINISHED-Alpha/);
		assert.match(summaryRefused.stop.reason, NO_CREDIT);

		const summaryTimedOut = await run({ summary: timedOut });
		assert.match(summaryTimedOut.text, /the reviewed parts are shown as produced\./);
		assert.deepEqual(kept(summaryTimedOut.text), NAMES, "summary timed out: the parts are shown, as the text says");

		// Two reviews run at once: no later review or summary is sent after the refusal.
		const reviewRefused = await run({ "review Alpha": refused(BALANCE_402) });
		assert.deepEqual(kept(reviewRefused.text), NAMES, "review refused: every finished part is kept");
		assert.deepEqual(reviewRefused.counts, { worker: 3, review: 2, summary: 0 });
		assert.match(reviewRefused.text, /### Part 3: Gamma part\nReview: not reviewed\n\nFINISHED-Gamma/);

		// No credit during the parts: the part that was already running is waited for and kept.
		const workerNoCredit = await run({ Alpha: refused(BALANCE_402) }, (key) => key === "Beta" ? new Promise((settle) => setTimeout(settle, 60)) : undefined);
		assert.deepEqual(kept(workerNoCredit.text), ["Beta"], "worker without credit: the running part is kept");
		assert.deepEqual(workerNoCredit.counts, { worker: 2, review: 0, summary: 0 });
		assert.match(workerNoCredit.text, NO_CREDIT);

		for (const [status, message, shown = message] of [[400, "400 Bad Request: messages is malformed"], [413, "413 request too large"], [400, "400 refusal: the model will not complete this request"], [402, COST_CEILING_402, "This request exceeds the per-request cost ceiling. Try a smaller request."]]) {
			const partRefused = await run({ Beta: refused(message) });
			assert.deepEqual(partRefused.counts, { worker: 3, review: 2, summary: 1 }, `${status}: the other parts are still worked, reviewed and combined`);
			assert.ok(partRefused.text.startsWith(`NOT FINISHED: part 2 ("Beta part") failed and produced no result; the request for part 2 was refused: ${shown}${shown.endsWith(".") ? "" : "."} Do not report the task as done.\n\n`), partRefused.text);
			assert.match(partRefused.text, /\n\nSUMMARY ALL\n/);
			assert.equal(partRefused.stop.reason, `Part 2 of the split task failed and produced no result. The request for part 2 was refused: ${shown}${shown.endsWith(".") ? "" : "."} Try again, or ask only for what is missing.`);
			assert.deepEqual(partRefused.details.failures, [{ kind: "part", index: 2, task: "Beta part", timeout: false, refused: shown }]);

			const both = await run({ Beta: refused(message), summary: refused(BALANCE_402) });
			assert.deepEqual(kept(both.text), ["Alpha", "Gamma"], `${status}, then the summary without credit: the finished parts are kept`);
		}
		// A key, access or model refusal is not about one part: it still ends the task at once.
		for (const message of ["403 Forbidden", "400 API key not valid", "400 The model gpt-4.1 does not exist", "400 Your credit balance is too low to access the API", "400 model_not_found", "400 m is not a valid model ID"]) {
			const forbidden = await run({ Alpha: refused(message) });
			assert.equal(forbidden.counts.worker, 2, message);
			assert.ok(forbidden.details.stopped.includes(message), forbidden.details.stopped);
		}

		// Beta is between two of its own calls when Alpha is refused: it sends no further call.
		const midway = await run(
			{ Alpha: refused("403 Forbidden"), Beta: fauxAssistantMessage([fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" }) },
			(key) => key === "Beta" ? new Promise((settle) => setTimeout(settle, 60)) : undefined,
		);
		assert.deepEqual(midway.counts, { worker: 2, review: 0, summary: 0 }, "no call after a refusal that ends the task");

		// Every part refused: nothing to review or combine.
		const allRefused = await run(Object.fromEntries(NAMES.map((name) => [name, refused("413 request too large")])));
		assert.deepEqual(allRefused.counts, { worker: 3, review: 0, summary: 0 });
		assert.match(allRefused.details.stopped, /413 request too large/);
		assert.doesNotMatch(allRefused.text, /Finished parts/);

		const oneReviewRefused = await run({ "review Beta": refused("413 request too large") });
		assert.deepEqual(oneReviewRefused.counts, { worker: 3, review: 3, summary: 1 }, "one refused review does not end the others");
		assert.match(oneReviewRefused.text, /\[needs-work\] Beta part \(flag: the review request was refused/);

		// Stopped by the user during the summary.
		const controller = new AbortController();
		const cancelled = await run({}, (key) => { if (key === "summary") controller.abort(); }, controller.signal);
		assert.deepEqual(kept(cancelled.text), NAMES, "stopped during the summary: every finished part is kept");
		assert.match(cancelled.text, /^NOT FINISHED: /);
		const early = new AbortController();
		const cancelledReview = await run({}, (key) => { if (key === "review Alpha") early.abort(); }, early.signal);
		assert.deepEqual(kept(cancelledReview.text), NAMES, "stopped during a review: every finished part is kept");
		assert.match(cancelledReview.text, /^NOT FINISHED: this split task was stopped before its parts were combined\./);

		// The text is bounded, and a key at the limit does not show its start.
		const long = await run({ Beta: fauxAssistantMessage(`${"b".repeat(5990)} ${KEY} ${"c".repeat(3000)}`), summary: timedOut });
		assert.match(long.text, /\[\d+ more characters of this part are not shown\]/);
		assert.ok(long.text.length < 7500, `bounded: ${long.text.length}`);
		assert.ok(!long.text.includes(KEY.slice(0, 8)));
		const critique = orchestrate.parseVerdict(`NEEDS WORK\n${"d ".repeat(95)}${KEY}`).critique;
		assert.ok(critique.startsWith("d d") && !critique.includes(KEY.slice(0, 8)), `a key at the review's own cut: ${critique}`);

		// /orchestrate shows the same parts.
		const plain = process.env.VINCI_PLAIN;
		process.env.VINCI_PLAIN = "1";
		try {
			for (const [name, replies] of [["refused", { summary: refused(BALANCE_402) }], ["timed out", { summary: timedOut }]]) {
				notices.length = 0;
				prepare(replies);
				await command.handler("Do Alpha, Beta and Gamma", ctx);
				assert.deepEqual(kept(notices.at(-1)), NAMES, `/orchestrate, summary ${name}: ${notices.at(-1)}`);
			}
		} finally {
			if (plain === undefined) delete process.env.VINCI_PLAIN;
			else process.env.VINCI_PLAIN = plain;
		}
		// Esc in the /orchestrate panel: it closes at once, then the finished parts get a panel of their own.
		const { initTheme } = await loader.import("@earendil-works/pi-coding-agent", { default: false });
		initTheme("dark", false);
		const theme = { fg: (_color, text) => text, bold: (text) => text };
		const savedTerm = process.env.TERM;
		process.env.TERM = "xterm-256color";
		try {
			for (const [name, replies, escapeAt, reason] of [
				["during the summary", {}, "summary", undefined],
				["while a refused review waits for the other one", { "review Alpha": refused(BALANCE_402) }, "review Beta", NO_CREDIT],
			]) {
				notices.length = 0;
				let onEscape;
				const panels = [];
				ctx.ui.custom = (factory) => new Promise((done) => {
					const panel = factory({ requestRender() {} }, theme, {}, (value) => { panel.dispose?.(); done(value); });
					if (!onEscape) onEscape = () => panel.handleInput("\x1b");
					else {
						panels.push(panel.render(120).join("\n"));
						done(undefined);
					}
				});
				prepare(replies, async (key) => {
					if (key !== escapeAt) return;
					await new Promise((settle) => setTimeout(settle, 30));
					onEscape();
				});
				await command.handler("Do Alpha, Beta and Gamma", ctx);
				assert.deepEqual(notices, ["Orchestration cancelled"], name);
				assert.equal(panels.length, 1, `Esc ${name}: the finished parts are shown`);
				assert.deepEqual(kept(panels[0]), NAMES, `Esc ${name}: ${panels[0]}`);
				if (reason) assert.match(panels[0], reason);
			}
		} finally {
			if (savedTerm === undefined) delete process.env.TERM;
			else process.env.TERM = savedTerm;
		}
	} finally {
		stops.clearVinciHardStop(keepTaskId);
		faux.unregister();
	}
}

console.log("orchestrate-parts-integration: finished parts are kept on every failure path");
