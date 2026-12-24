import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { classifyVinciTaskState } from "../../../vinci/extensions/lib/task-outcome.ts";
import { getVinciUiState, resetShellUiState } from "../../../vinci/extensions/lib/ui-state.ts";
import { getVinciVerificationState } from "../../../vinci/extensions/lib/verification-state.ts";
import provider from "../../../vinci/extensions/vinci-provider.ts";
import shell from "../../../vinci/extensions/vinci-shell.ts";
import { vinciFriendlyError } from "../src/modes/interactive/components/assistant-message.ts";
import { latestRunOutcome, printModeExitCode } from "../src/modes/print-mode.ts";

const shown =
	"This step took longer than the 120-second limit, so it wasn't finished. Changes from earlier steps are kept. Type continue to go on in smaller steps. What was used up to that point is charged.";
const instruction =
	"Your previous step was cut off by the 120-second limit before it finished. Work in smaller steps now: split large writes or edits into several smaller ones.";
const timeout = {
	role: "assistant",
	provider: "vinci",
	stopReason: "error",
	errorCode: "timeout",
	errorMessage: "The request exceeded the 120 second limit. Use a shorter max_tokens or retry later.",
};

test("receipt stays blocked with the full warning within 240 characters", () => {
	const outcome = classifyVinciTaskState([timeout], [], getVinciVerificationState());
	assert.deepEqual(outcome, { state: "BLOCKED", reason: shown, cutOff: "timeout" });
	assert.ok(outcome.reason.length <= 240);
});

test("interactive coded 504 warns about the unfinished step", () => {
	assert.deepEqual(vinciFriendlyError("504: {}", true, timeout), { text: shown, tone: "warning" });
});

test("uncoded 504 and other providers retain their existing errors", () => {
	assert.deepEqual(vinciFriendlyError("504: {}", true, { provider: "vinci" }), {
		text: "Vinci's servers are having trouble right now — this is on our end, not your setup. Give it a moment and try again.",
		tone: "muted",
	});
	for (const message of [
		{ ...timeout, provider: "other" },
		{ ...timeout, errorCode: undefined },
	]) {
		assert.equal(vinciFriendlyError(message.errorMessage, true, message), null);
		const result = printModeExitCode({ mode: "text", lastMessage: message, submitted: ["go"] });
		assert.equal(result.message, message.errorMessage);
	}
});

// [vinci] CLI-125 keeps the interactive warning separate from print-mode recovery.
const rerun =
	"This step took longer than the 120-second limit, so it wasn't finished. Changes from earlier steps are kept. Run the task again in smaller steps. What was used up to that point is charged.";
const resume =
	'This step took longer than the 120-second limit, so it wasn\'t finished. Changes from earlier steps are kept. What was used up to that point is charged. To go on in smaller steps, run: vinci -c -p "continue"';

test("print reports the warning and exits 1", () => {
	assert.deepEqual(printModeExitCode({ mode: "text", lastMessage: timeout, submitted: ["go"] }), {
		exitCode: 1,
		emitText: false,
		message: rerun,
	});
});

for (const mode of ["text", "json"] as const) {
	test(`${mode} suggests continue only when eligible`, () => {
		for (const continueCommand of [true, false, undefined]) {
			assert.deepEqual(printModeExitCode({ mode, lastMessage: timeout, submitted: ["go"], continueCommand }), {
				exitCode: 1,
				emitText: false,
				message: continueCommand ? resume : rerun,
			});
		}
	});

	test(`${mode} reports a blocked orchestration without changing stdout`, () => {
		const closingNotice = "Part 2 of the split task failed and produced no result.";
		const input = { mode, lastMessage: { role: "assistant", stopReason: "stop" }, submitted: ["go"] };
		assert.deepEqual(printModeExitCode({ ...input, headlessExitHint: 3, closingNotice }), {
			exitCode: 3,
			emitText: mode === "text",
			message: closingNotice,
		});
		assert.equal(printModeExitCode({ ...input, closingNotice }).message, undefined);
		assert.equal(printModeExitCode({ ...input, headlessExitHint: 3 }).message, undefined);
	});
}

test("print: verified work whose wrap-up hit the limit says so, without 'wasn't finished' or the command", () => {
	for (const continueCommand of [true, false]) {
		assert.deepEqual(
			printModeExitCode({
				mode: "text",
				lastMessage: timeout,
				submitted: ["go"],
				continueCommand,
				verifiedWrapUpTimeout: true,
			}),
			{
				exitCode: 1,
				emitText: false,
				message:
					"The final summary was cut off by the 120-second limit, but the verified work is complete. What was used up to that point is charged.",
			},
		);
	}
});

test("print uses only the outcome recorded after this run's last message, never an earlier run's", () => {
	const blocked = {
		state: "BLOCKED",
		hardStop: { source: "orchestrate" },
		reason: "Part 2 of the split task failed.",
	};
	const outcome = (data: object) => ({ type: "custom", customType: "vinci-task-outcome", data });
	const message = { type: "message" };
	const other = { type: "custom", customType: "vinci-print-start" };
	// This run recorded its outcome after its final message (other custom entries may follow it).
	assert.deepEqual(latestRunOutcome([message, outcome(blocked), other]), blocked);
	// Resumed session, this run recorded no outcome on the branch: the earlier run's outcome is stale.
	assert.equal(latestRunOutcome([outcome(blocked), message, other]), undefined);
	assert.equal(latestRunOutcome([message, outcome(blocked), message]), undefined);
	assert.equal(latestRunOutcome([]), undefined);
});

// [vinci] Supply persisted history for a fresh provider instance.
function events(extension = provider, sessionManager?: { getBranch: () => unknown[] }) {
	type Handler = (event: object, ctx: object) => unknown;
	const handlers = new Map<string, Handler>();
	extension({
		registerProvider() {},
		registerCommand() {},
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
	} as unknown as ExtensionAPI);
	return (type: string, data: object) =>
		handlers.get(type)?.({ type, ...data }, { model: { provider: "vinci" }, sessionManager });
}

test("shell recovery detail replaces the raw gateway diagnostic", () => {
	try {
		events(shell)("message_end", { message: timeout });
		assert.equal(getVinciUiState().providerError, shown);
	} finally {
		resetShellUiState();
	}
});

const payload = { model: "auto", max_tokens: 32768, messages: [{ role: "user", content: "continue" }] };

// [vinci] CLI-125: only the last persisted message can arm a restarted process.
test("continue after restart uses the timeout once and ignores trailing custom entries", async () => {
	const branch = [
		{ type: "message", message: timeout },
		{ type: "custom", customType: "vinci-task-outcome" },
	];
	const emit = events(provider, { getBranch: () => branch });
	emit("input", { text: "continue" });
	assert.deepEqual(await emit("before_provider_request", { payload }), {
		...payload,
		messages: [{ role: "user", content: `continue\n\n${instruction}` }],
	});
	assert.deepEqual(await emit("before_provider_request", { payload }), payload);
});

test("restart ignores an earlier timeout, unrelated input, or unavailable history", async () => {
	for (const last of [{ role: "user" }, { ...timeout, errorCode: undefined }, { ...timeout, provider: "other" }]) {
		const emit = events(provider, {
			getBranch: () => [timeout, last].map((message) => ({ type: "message", message })),
		});
		emit("input", { text: "continue" });
		assert.deepEqual(await emit("before_provider_request", { payload }), payload);
	}
	const unrelated = events(provider, { getBranch: () => [{ type: "message", message: timeout }] });
	unrelated("input", { text: "start another task" });
	assert.deepEqual(await unrelated("before_provider_request", { payload }), payload);
	const unavailable = events(provider, {
		getBranch() {
			throw new Error("missing branch");
		},
	});
	unavailable("input", { text: "continue" });
	assert.deepEqual(await unavailable("before_provider_request", { payload }), payload);
});

test("continue appends the line to the typed continue only, on the first request, without changing history or max_tokens", async () => {
	const emit = events();
	const history = [timeout];
	const before = structuredClone({ history, payload });
	emit("agent_end", { messages: history });
	emit("input", { text: "continue" });
	assert.deepEqual(await emit("before_provider_request", { payload }), {
		...payload,
		messages: [{ role: "user", content: `continue\n\n${instruction}` }],
	});
	assert.deepEqual({ history, payload }, before);
	assert.deepEqual(await emit("before_provider_request", { payload }), payload);
	emit("agent_end", { messages: [], willRetry: true });
	assert.deepEqual(await emit("before_provider_request", { payload }), payload);
});

test("the system prompt and earlier messages stay byte-identical (prompt-cache prefix); no system message is added", async () => {
	const emit = events();
	emit("agent_end", { messages: [timeout] });
	emit("input", { text: "OK, keep going!" });
	const system = { role: "system", content: "Original" };
	const earlier = { role: "user", content: [{ type: "text", text: "Build it." }] };
	const assistant = { role: "assistant", content: "Working." };
	const last = { role: "user", content: [{ type: "text", text: "OK, keep going!" }] };
	const request = { ...payload, messages: [system, earlier, assistant, last] };
	const sent = (await emit("before_provider_request", { payload: request })) as { messages: unknown[] };
	assert.deepEqual(sent.messages.slice(0, 3), [system, earlier, assistant]);
	assert.deepEqual(sent.messages[3], {
		role: "user",
		content: [
			{ type: "text", text: "OK, keep going!" },
			{ type: "text", text: instruction },
		],
	});
	assert.equal(sent.messages.filter((message) => (message as { role: string }).role === "system").length, 1);
	assert.deepEqual(last.content, [{ type: "text", text: "OK, keep going!" }]);
});

test("continue line and a pending affordability clamp both apply to the same request", async () => {
	const emit = events();
	emit("after_provider_response", { status: 402, headers: {} });
	await emit("message_end", {
		message: {
			role: "assistant",
			stopReason: "error",
			provider: "vinci",
			errorMessage: JSON.stringify({
				message:
					"This request requires more credits, or fewer max_tokens.\nYou requested up to 131072 tokens, but can only afford 23014. ...",
			}),
		},
	});
	emit("agent_end", { messages: [timeout] });
	emit("input", { text: "continue" });
	assert.deepEqual(await emit("before_provider_request", { payload }), {
		...payload,
		max_tokens: 23014,
		messages: [{ role: "user", content: `continue\n\n${instruction}` }],
	});
});

test("other input and normal endings clear the pending instruction", async () => {
	const emit = events();
	emit("agent_end", { messages: [timeout] });
	emit("input", { text: "do something else" });
	assert.deepEqual(await emit("before_provider_request", { payload }), payload);
	emit("input", { text: "continue" });
	assert.deepEqual(await emit("before_provider_request", { payload }), payload);
	emit("agent_end", { messages: [timeout] });
	emit("agent_end", { messages: [timeout, { role: "assistant", stopReason: "stop" }] });
	emit("input", { text: "continue" });
	assert.deepEqual(await emit("before_provider_request", { payload }), payload);
});
