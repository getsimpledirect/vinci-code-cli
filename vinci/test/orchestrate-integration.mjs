import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createJiti } from "jiti/static";

const here = dirname(fileURLToPath(import.meta.url));
const loader = createJiti(import.meta.url, { moduleCache: false, tryNative: false });
const orchestrate = await loader.import(resolve(here, "../extensions/vinci-orchestrate.ts"), { default: false });

let abortedCalls = 0;
const abortedResult = await orchestrate.withRetry(async () => {
	abortedCalls++;
	return { stopReason: "aborted" };
});
assert.equal(abortedResult.stopReason, "aborted");
assert.equal(abortedCalls, 1, "aborted completion results must return without retry or backoff");

let errorCalls = 0;
const recovered = await orchestrate.withRetry(async () => {
	errorCalls++;
	return errorCalls === 1 ? { stopReason: "error" } : { stopReason: "stop" };
}, undefined, 2);
assert.equal(recovered.stopReason, "stop");
assert.equal(errorCalls, 2, "error completion results must still retry");

const controller = new AbortController();
let backoffCalls = 0;
const started = Date.now();
const abortingRetry = orchestrate.withRetry(async () => {
	backoffCalls++;
	return { stopReason: "error" };
}, controller.signal, 2);
setTimeout(() => controller.abort(), 20);
await assert.rejects(abortingRetry, /aborted/);
assert.equal(backoffCalls, 1);
assert.ok(Date.now() - started < 500, "aborting during retry backoff must stop the wait promptly");

const fanoutFaux = registerFauxProvider({
	api: "faux:orchestrate-fanout",
	provider: "faux-orchestrate-fanout",
	models: [{ id: "forte" }],
});
try {
	fanoutFaux.setResponses([
		fauxAssistantMessage("1. Empty worker part\n2. Surviving worker part"),
		fauxAssistantMessage("  \n"),
		fauxAssistantMessage("surviving worker output"),
		fauxAssistantMessage("  \n"),
		fauxAssistantMessage("PASS\nThe surviving result is solid."),
		fauxAssistantMessage("  \n"),
	]);
	const result = await orchestrate.runOrchestrator(
		fanoutFaux.getModel("forte"),
		{ apiKey: "faux-key" },
		"Complete both parts",
		resolve(here, "../.."),
		{ find: () => undefined },
		"orchestrate-fanout-test",
	);
	assert.equal(result.parts.length, 2);
	assert.equal(result.parts[0].result, "");
	assert.deepEqual(
		{ verdict: result.parts[0].verdict, critique: result.parts[0].critique },
		{ verdict: "needs-work", critique: "grader returned no usable output" },
	);
	assert.equal(result.parts[1].result, "surviving worker output");
	assert.equal(result.parts[1].verdict, "pass");
	assert.match(result.synthesis, /No stronger Vinci class was used/);
	assert.match(result.synthesis, /Synthesis unavailable — the reviewed parts are shown as produced\./);
} finally {
	fanoutFaux.unregister();
}

const plannerFaux = registerFauxProvider({
	api: "faux:orchestrate-planner",
	provider: "faux-orchestrate-planner",
	models: [{ id: "forte" }],
});
try {
	plannerFaux.setResponses([
		fauxAssistantMessage("  \n"),
		fauxAssistantMessage("single worker output"),
		fauxAssistantMessage("PASS\nThe result is solid."),
		fauxAssistantMessage("single synthesis"),
	]);
	const result = await orchestrate.runOrchestrator(
		plannerFaux.getModel("forte"),
		{ apiKey: "faux-key" },
		"Use the original task",
		resolve(here, "../.."),
		{ find: () => undefined },
		"orchestrate-planner-test",
	);
	assert.equal(result.parts.length, 1);
	assert.equal(result.parts[0].task, "Use the original task");
	assert.equal(result.synthesis, "single synthesis");
} finally {
	plannerFaux.unregister();
}

// CLI-120: the Vinci gateway's own 120 s limit (provider "vinci", errorCode "timeout") is never resent,
// on any orchestrator call; every other error keeps today's 5 tries. The gateway sentence is the real one.
const GATEWAY_TIMEOUT = "The request exceeded the 120 second limit. Use a shorter max_tokens or retry later.";
const gatewayError = (coded, provider = "vinci") => ({
	stopReason: "error",
	provider,
	errorMessage: GATEWAY_TIMEOUT,
	...(coded ? { errorCode: "timeout" } : {}),
});
for (const [name, result, expected] of [
	["coded Vinci timeout", gatewayError(true), 1],
	["uncoded Vinci error", gatewayError(false), 5],
	["timeout code from another provider", gatewayError(true, "openai"), 5],
]) {
	let calls = 0;
	const returned = await orchestrate.withRetry(async () => {
		calls++;
		return result;
	});
	assert.equal(returned.stopReason, "error");
	assert.equal(calls, expected, `withRetry, ${name}: expected ${expected} calls, got ${calls}`);
}

// The worker's forced final answer (after its exploration steps run out) takes the same rule.
for (const [coded, expectedFinals] of [
	[true, 1],
	[false, 5],
]) {
	const counts = { planner: 0, worker: 0, final: 0, grader: 0, synth: 0 };
	const step = (context) => {
		const system = context.systemPrompt ?? "";
		if (system.startsWith("You are Vinci's planner")) return counts.planner++, fauxAssistantMessage("  \n");
		if (system.includes("out of exploration steps")) {
			counts.final++;
			return {
				...fauxAssistantMessage(""),
				stopReason: "error",
				errorMessage: GATEWAY_TIMEOUT,
				...(coded ? { errorCode: "timeout" } : {}),
			};
		}
		if (system.startsWith("You are one focused sub-agent")) {
			counts.worker++;
			return fauxAssistantMessage([fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" });
		}
		if (system.startsWith("You are a strict reviewer")) return counts.grader++, fauxAssistantMessage("PASS\nok");
		return counts.synth++, fauxAssistantMessage("synthesis");
	};
	const finalFaux = registerFauxProvider({ api: `faux:orchestrate-final-${coded}`, provider: "vinci", models: [{ id: "forte" }] });
	try {
		finalFaux.setResponses(Array.from({ length: 40 }, () => step));
		await orchestrate.runOrchestrator(
			finalFaux.getModel("forte"),
			{ apiKey: "faux-key" },
			"Exhaust the worker's exploration steps",
			resolve(here, "../.."),
			{ find: () => undefined },
			`orchestrate-final-${coded}`,
		);
		assert.equal(counts.worker, 4, "the worker must use all four exploration steps first");
		assert.equal(
			counts.final,
			expectedFinals,
			`worker final, ${coded ? "coded" : "uncoded"}: expected ${expectedFinals} calls, got ${counts.final}`,
		);
	} finally {
		finalFaux.unregister();
	}
}

console.log("orchestrate-integration: completion degradation checks passed");
