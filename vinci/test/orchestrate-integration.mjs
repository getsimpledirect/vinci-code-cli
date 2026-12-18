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
	assert.deepEqual(result.failures, [
		{ kind: "part", index: 1, task: "Empty worker part", timeout: false },
		{ kind: "synthesis", timeout: false },
	]);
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
	assert.deepEqual(result.failures, []);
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

// CLI-125: exercise the registered tool and the registry seen by the receipt.
const stops = await loader.import(resolve(here, "../extensions/lib/hard-stop.ts"), { default: false });
const toolFaux = registerFauxProvider({ api: "faux:orchestrate-tool", provider: "vinci", models: [{ id: "forte" }] });
const taskId = "orchestrate-tool-test";
try {
	let tool;
	orchestrate.default({
		registerTool(definition) { tool = definition; },
		registerCommand() {},
	});
	const ctx = {
		cwd: resolve(here, "../.."),
		model: toolFaux.getModel("forte"),
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "faux-key" }),
			find: () => undefined,
		},
		sessionManager: { getSessionId: () => taskId },
	};
	const timeout = (coded = true) => ({ ...fauxAssistantMessage(""), ...gatewayError(coded) });
	const run = async (workers = ["first", "second"], synthesis = "combined") => {
		const responses = [
			workers.map((_, index) => `${index + 1}. Task ${index + 1}`).join("\n"),
			...workers,
			...workers.map(() => "PASS"),
			...(Array.isArray(synthesis) ? synthesis : [synthesis]),
		];
		toolFaux.setResponses(responses.map((response) => typeof response === "string" ? fauxAssistantMessage(response) : response));
		return tool.execute("split", { task: "Complete the parts" }, undefined, undefined, ctx);
	};
	const success = await run();
	assert.doesNotMatch(success.content[0].text, /NOT FINISHED/);
	assert.deepEqual(success.details, { tool: "orchestrate", failures: [] });
	assert.equal(stops.getVinciHardStop(taskId), undefined);

	for (const coded of [true, false]) {
		// Uncoded gateway errors retain the existing five attempts.
		const result = await run(undefined, Array.from({ length: coded ? 1 : 5 }, () => timeout(coded)));
		assert.ok(result.content[0].text.startsWith(
			`NOT FINISHED: the final summary of this split task failed${coded ? " (it hit the 120-second limit)" : ""}, so the parts were not combined. Do not report the task as done.\n\n`,
		));
		assert.deepEqual(result.details.failures, [{ kind: "synthesis", timeout: coded }]);
		const stop = stops.getVinciHardStop(taskId);
		assert.equal(stop.source, "orchestrate");
		assert.equal(stop.reason, coded
			? "The final summary of the split task failed because it hit the 120-second limit, so its parts were not combined into one result. What was used up to that point is charged. Try again, or ask only for what is missing."
			: "The final summary of the split task failed, so its parts were not combined into one result. Try again, or ask only for what is missing.");
		assert.equal(stops.resolveVinciHardStopByFinalization(ctx, "git commit -m done"), false);
		await run();
		assert.equal(stops.getVinciHardStop(taskId), undefined);
	}

	const worker = await run(["first", timeout()]);
	assert.ok(worker.content[0].text.startsWith('NOT FINISHED: part 2 ("Task 2") failed and produced no result (it hit the 120-second limit). Do not report the task as done.\n\ncombined'));
	assert.deepEqual(worker.details.failures, [{ kind: "part", index: 2, task: "Task 2", timeout: true }]);
	assert.equal(stops.getVinciHardStop(taskId).source, "orchestrate");
	assert.equal(stops.getVinciHardStop(taskId).reason, "Part 2 of the split task failed because it hit the 120-second limit and produced no result. What was used up to that point is charged. Try again, or ask only for what is missing.");
	await run();

	const both = await run(["first", timeout(), "  "], "  ");
	assert.match(both.content[0].text, /^NOT FINISHED: the final summary .*parts 2 and 3 failed .*Do not report the task as done\.\n\n/);
	// Part 2 timed out, part 3 did not: no limit clause, but the timed-out part was charged, so the charge
	// sentence appears (lead ruling n1 → b); each added sentence once, at the end.
	assert.equal(stops.getVinciHardStop(taskId).reason, "The final summary of the split task failed, so its parts were not combined into one result. Parts 2 and 3 of the split task failed and produced no result. What was used up to that point is charged. Try again, or ask only for what is missing.");
	await run();

	const allTimedOut = await run([timeout(), timeout()]);
	assert.deepEqual(allTimedOut.details.failures.map((failure) => failure.timeout), [true, true]);
	assert.equal(stops.getVinciHardStop(taskId).reason, "Parts 1 and 2 of the split task failed because they hit the 120-second limit and produced no result. What was used up to that point is charged. Try again, or ask only for what is missing.");
	await run();

	stops.recordVinciHardStop(taskId, "latch", "Frozen");
	await run();
	assert.equal(stops.getVinciHardStop(taskId).source, "latch");
} finally {
	stops.clearVinciHardStop(taskId);
	toolFaux.unregister();
}

console.log("orchestrate-integration: completion degradation checks passed");
