import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { classifyVinciTaskState } from "../../../vinci/extensions/lib/task-outcome.ts";
import { getVinciUiState, resetShellUiState } from "../../../vinci/extensions/lib/ui-state.ts";
import { getVinciVerificationState } from "../../../vinci/extensions/lib/verification-state.ts";
import provider from "../../../vinci/extensions/vinci-provider.ts";
import shell from "../../../vinci/extensions/vinci-shell.ts";
import { vinciFriendlyError } from "../src/modes/interactive/components/assistant-message.ts";
import { printModeExitCode } from "../src/modes/print-mode.ts";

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
	assert.deepEqual(outcome, { state: "BLOCKED", reason: shown });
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

test("print reports the warning and exits 1", () => {
	assert.deepEqual(printModeExitCode({ mode: "text", lastMessage: timeout, submitted: ["go"] }), {
		exitCode: 1,
		emitText: false,
		message: shown,
	});
});

function events(extension = provider) {
	type Handler = (event: object, ctx: object) => unknown;
	const handlers = new Map<string, Handler>();
	extension({
		registerProvider() {},
		registerCommand() {},
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
	} as unknown as ExtensionAPI);
	return (type: string, data: object) => handlers.get(type)?.({ type, ...data }, { model: { provider: "vinci" } });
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
