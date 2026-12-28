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
const gatewayRetryCases = [
	["coded Vinci timeout", gatewayError(true), 1],
	["uncoded Vinci error", gatewayError(false), 5],
	["timeout code from another provider", gatewayError(true, "openai"), 5],
];
// Each fake response has its own call count. Overlap the real backoff waits within this table only.
await Promise.all(gatewayRetryCases.map(async ([name, result, expected]) => {
	let calls = 0;
	const returned = await orchestrate.withRetry(async () => {
		calls++;
		return result;
	});
	assert.equal(returned.stopReason, "error");
	assert.equal(calls, expected, `withRetry, ${name}: expected ${expected} calls, got ${calls}`);
}));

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
		// CLI-144: a later split that succeeds never clears an earlier split's failure.
		await run();
		assert.equal(stops.getVinciHardStop(taskId)?.reason, stop.reason, "order B: the first split's failure stays");
		stops.clearVinciHardStop(taskId);
	}

	// CLI-144 order A: a refused staging, then a split that loses a part, then a commit that lands.
	stops.recordFinalizationRefusal(ctx, "guard", "git add -A", "Blocked for breadth.");
	await run(["first", timeout()]);
	assert.equal(stops.resolveVinciHardStopByFinalization(ctx, "git add a.ts && git commit -m x"), true);
	assert.equal(stops.getVinciHardStop(taskId)?.source, "orchestrate", "order A: the split failure outlives the commit");
	const outcomes = await loader.import(resolve(here, "../extensions/lib/task-outcome.ts"), { default: false });
	const verification = await loader.import(resolve(here, "../extensions/lib/verification-state.ts"), { default: false });
	const outcome = () => outcomes.buildVinciTaskOutcome({
		taskId,
		messages: [
			{ role: "user", content: "Do the big task" },
			{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All parts are finished." }] },
		],
		changedFiles: [],
		verification: verification.getVinciVerificationState(),
		cwd: ctx.cwd,
	});
	assert.equal(outcome().state, "BLOCKED", "order A: the outcome is not Done");
	assert.match(outcome().reason, /^Part 2 of the split task failed/);
	stops.clearVinciHardStop(taskId);
	// Control: the refused staging alone is still cleared by the commit that lands.
	stops.recordFinalizationRefusal(ctx, "guard", "git add -A", "Blocked for breadth.");
	assert.equal(outcome().state, "BLOCKED");
	assert.equal(stops.resolveVinciHardStopByFinalization(ctx, "git add a.ts && git commit -m x"), true);
	assert.equal(stops.getVinciHardStop(taskId), undefined);
	assert.equal(outcome().state, "DONE", "control: no split failure, so the landed commit clears the refusal");

	const worker = await run(["first", timeout()]);
	assert.ok(worker.content[0].text.startsWith('NOT FINISHED: part 2 ("Task 2") failed and produced no result (it hit the 120-second limit). Do not report the task as done.\n\ncombined'));
	assert.deepEqual(worker.details.failures, [{ kind: "part", index: 2, task: "Task 2", timeout: true }]);
	assert.equal(stops.getVinciHardStop(taskId).source, "orchestrate");
	assert.equal(stops.getVinciHardStop(taskId).reason, "Part 2 of the split task failed because it hit the 120-second limit and produced no result. What was used up to that point is charged. Try again, or ask only for what is missing.");
	stops.clearVinciHardStop(taskId);

	const both = await run(["first", timeout(), "  "], "  ");
	assert.match(both.content[0].text, /^NOT FINISHED: the final summary .*parts 2 and 3 failed .*Do not report the task as done\.\n\n/);
	// Part 2 timed out, part 3 did not: no limit clause, but the timed-out part was charged, so the charge
	// sentence appears (lead ruling n1 → b); each added sentence once, at the end.
	assert.equal(stops.getVinciHardStop(taskId).reason, "The final summary of the split task failed, so its parts were not combined into one result. Parts 2 and 3 of the split task failed and produced no result. What was used up to that point is charged. Try again, or ask only for what is missing.");
	stops.clearVinciHardStop(taskId);

	const allTimedOut = await run([timeout(), timeout()]);
	assert.deepEqual(allTimedOut.details.failures.map((failure) => failure.timeout), [true, true]);
	assert.equal(stops.getVinciHardStop(taskId).reason, "Parts 1 and 2 of the split task failed because they hit the 120-second limit and produced no result. What was used up to that point is charged. Try again, or ask only for what is missing.");
	stops.clearVinciHardStop(taskId);

	stops.recordVinciHardStop(taskId, "latch", "Frozen");
	await run();
	assert.equal(stops.getVinciHardStop(taskId).source, "latch");
} finally {
	stops.clearVinciHardStop(taskId);
	toolFaux.unregister();
}

// CLI-147: the warnings about a failed planner or part mask a key the provider repeats. The coded timeout is
// only there because it is never resent, so the row needs no retry waits.
{
	const key = `sk-proj-${"Ab3dEf6hJk9mNp2qRs5t".repeat(2)}`;
	const keyFaux = registerFauxProvider({ api: "faux:orchestrate-key", provider: "vinci", models: [{ id: "forte" }] });
	const failure = { ...fauxAssistantMessage(""), stopReason: "error", errorCode: "timeout", errorMessage: `upstream said Authorization: Bearer ${key}` };
	const warnings = [];
	const originalWarn = console.warn;
	console.warn = (...values) => warnings.push(values.join(" "));
	try {
		keyFaux.setResponses(Array.from({ length: 40 }, () => failure));
		await orchestrate.runOrchestrator(
			keyFaux.getModel("forte"),
			{ apiKey: "faux-key" },
			"Test the masked warnings",
			resolve(here, "../.."),
			{ getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "faux-key" }), find: () => undefined },
			"orchestrate-key-test",
		).catch(() => {});
	} finally {
		console.warn = originalWarn;
		keyFaux.unregister();
	}
	for (const start of ["Orchestrator planner returned no usable output: ", "Orchestrator worker failed for subtask "]) {
		const line = warnings.find((warning) => warning.startsWith(start));
		assert.ok(line, `${start}: the warning was written`);
		assert.match(line, /upstream said Authorization: Bearer <vinci-secret>/);
	}
	assert.ok(!warnings.join("\n").includes(key.slice(0, 14)), "no part of the key in any warning");
}

// CLI-124: a request that cannot succeed on a resend (no credit, refused) is sent once; outages keep retrying.
const BALANCE_402 = '402: {"error":{"code":"balance_exhausted","message":"Your Vinci balance is exhausted."}}';
const IN_FLIGHT_402 = '402: {"error":{"code":"in_flight_budget_exhausted","message":"Other requests hold your remaining credit."}}';
const AFFORD_402 = "402 You requested up to 1200 tokens, but can only afford 300";
const refusedError = (errorMessage, provider = "vinci") => ({ stopReason: "error", provider, errorMessage });
const refusalRetryCases = [
	["Vinci balance exhausted (402)", refusedError(BALANCE_402), 1],
	["Vinci 402 without a code", refusedError("402 Payment Required"), 1],
	["invalid key (401)", refusedError("401 invalid_api_key"), 1],
	["forbidden (403)", refusedError("403 Forbidden"), 1],
	["bad request (400)", refusedError("400 Bad Request: messages is malformed"), 1],
	["another provider without quota", refusedError("429 insufficient_quota", "openai"), 1],
	// Positive controls: these keep today's retries (2 tries here, to keep the backoff short).
	["Vinci in-flight budget (402, waits for other requests)", refusedError(IN_FLIGHT_402), 2],
	["Vinci affordability (402, can be met later)", refusedError(AFFORD_402), 2],
	["rate limit (429)", refusedError("429 Too Many Requests"), 2],
	["outage (503)", refusedError("503 Service Unavailable"), 2],
	["Vinci capacity", refusedError("Vinci is at capacity right now"), 2],
	["connection refused", refusedError("connect ECONNREFUSED: connection refused"), 2],
	["Vinci's own max_tokens=402 message", refusedError("max_tokens=402; please retry"), 2],
	["unknown error", refusedError("something unexpected happened"), 2],
	["no message", { stopReason: "error", provider: "vinci" }, 2],
];
await Promise.all(refusalRetryCases.map(async ([name, result, expected]) => {
	let calls = 0;
	const returned = await orchestrate.withRetry(async () => {
		calls++;
		return result;
	}, undefined, 2);
	assert.equal(returned.stopReason, "error");
	assert.equal(calls, expected, `withRetry, ${name}: expected ${expected} calls, got ${calls}`);
}));
assert.match(
	orchestrate.finalErrorReason(refusedError(BALANCE_402), "task-1"),
	/^BLOCKED: budget — Vinci credits are exhausted\. Review or restore credits at \S+\.$/,
	"a Vinci no-credit refusal keeps the main loop's own message",
);
assert.equal(
	orchestrate.finalErrorReason(refusedError("403 Forbidden: this key cannot use forte")),
	"The split task stopped because the request was refused: 403 Forbidden: this key cannot use forte",
);
assert.equal(orchestrate.finalErrorReason({ ...gatewayError(true) }), undefined, "the coded 120 s timeout stays a CLI-120 case");
// PL conditions on the provider's text: secrets masked BEFORE the 240-character cut, control characters and
// line breaks removed, and an empty remainder ends the sentence at "refused.".
const KEY = `sk-${"A1b2C3d4E5f6G7h8".repeat(3)}`;
const keyed = orchestrate.SPLIT_REFUSED(`403 Forbidden: key ${KEY} may not use this model`);
assert.ok(!keyed.includes(KEY) && !keyed.includes(KEY.slice(3, 23)), `the key must be masked: ${keyed}`);
assert.match(keyed, /^The split task stopped because the request was refused: 403 Forbidden: key \S+ may not use this model$/);
// A key that straddles character 240 is masked before the cut, so no part of it shows.
const straddle = orchestrate.SPLIT_REFUSED(`403 ${"x".repeat(225)} ${KEY}`);
assert.ok(!straddle.includes(KEY.slice(0, 8)), `a key cut at 240 must not show its start: ${straddle}`);
const cleaned = orchestrate.SPLIT_REFUSED("403 Forbidden\r\n\x1b[31mred\x1b[0m\x07 and\ttabbed");
assert.equal(cleaned, "The split task stopped because the request was refused: 403 Forbidden red and tabbed");
assert.equal(orchestrate.SPLIT_REFUSED("\x1b[2J\r\n\x07  "), "The split task stopped because the request was refused.");
assert.ok(orchestrate.SPLIT_REFUSED(`400 ${"y".repeat(500)}`).length <= "The split task stopped because the request was refused: ".length + 240);

// The whole split task stops at the first final refusal: no other part, review or summary is sent,
// the task is not reported as done, and the customer sees the refusal's own message.
const stopFaux = registerFauxProvider({ api: "faux:orchestrate-stop", provider: "vinci", models: [{ id: "forte" }] });
const stopTaskId = "orchestrate-stop-test";
try {
	let tool;
	orchestrate.default({ registerTool(definition) { tool = definition; }, registerCommand() {} });
	const ctx = {
		cwd: resolve(here, "../.."),
		model: stopFaux.getModel("forte"),
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "faux-key" }), find: () => undefined },
		sessionManager: { getSessionId: () => stopTaskId },
	};
	const refused = (message) => ({ ...fauxAssistantMessage(""), ...refusedError(message) });
	for (const [name, plan, workers, expected] of [
		// planner refused: nothing else is sent (old code: 5 planner tries, then a part, its review and the summary)
		["planner", refused(BALANCE_402), [], { planner: 1, worker: 0, grader: 0, synth: 0 }],
		// 3 parts, 2 at a time: part 1 refused, part 2 (already running) finishes, part 3 never starts; no review, no summary
		["worker", fauxAssistantMessage("1. Task 1\n2. Task 2\n3. Task 3"), [refused(BALANCE_402), fauxAssistantMessage("second")], { planner: 1, worker: 2, grader: 0, synth: 0 }],
	]) {
		const counts = { planner: 0, worker: 0, grader: 0, synth: 0 };
		const step = (context) => {
			const system = context.systemPrompt ?? "";
			if (system.startsWith("You are Vinci's planner")) return counts.planner++, plan;
			if (system.startsWith("You are one focused sub-agent")) return workers[counts.worker++] ?? fauxAssistantMessage("third");
			if (system.startsWith("You are a strict reviewer")) return counts.grader++, fauxAssistantMessage("PASS\nok");
			return counts.synth++, fauxAssistantMessage("synthesis");
		};
		stopFaux.setResponses(Array.from({ length: 30 }, () => step));
		const result = await tool.execute("split", { task: "Complete the parts" }, undefined, undefined, ctx);
		await new Promise((settle) => setTimeout(settle, 100)); // let a part that was already running finish
		assert.deepEqual(counts, expected, `${name} refusal: model calls ${JSON.stringify(counts)}`);
		assert.ok(result.content[0].text.startsWith("NOT FINISHED: the split task stopped after a request was refused"), `${name}: ${result.content[0].text}`);
		assert.match(result.content[0].text, /BLOCKED: budget — Vinci credits are exhausted\./);
		assert.match(result.details.stopped, /^BLOCKED: budget — Vinci credits are exhausted\./);
		const stop = stops.getVinciHardStop(stopTaskId);
		assert.equal(stop.source, "orchestrate");
		assert.equal(stop.reason, result.details.stopped);
		stops.clearVinciHardStop(stopTaskId);
	}
} finally {
	stops.clearVinciHardStop(stopTaskId);
	stopFaux.unregister();
}

console.log("orchestrate-integration: completion degradation checks passed");
