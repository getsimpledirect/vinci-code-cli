/**
 * Prompt submission order & input-handler deferral tests (#188).
 */

import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createHarnessWithExtensions, type Harness } from "./test-harness.ts";

function userTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "user")
		.map((message) => {
			if (typeof message.content === "string") {
				return message.content;
			}
			return message.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("");
		});
}

async function within<T>(promise: Promise<T>, timeoutMs = 4_000): Promise<T> {
	return await Promise.race([
		promise,
		delay(timeoutMs).then(() => {
			throw new Error(`Timed out after ${timeoutMs}ms (possible deadlock)`);
		}),
	]);
}

describe("AgentSession prompt submission order (#188)", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("orders a followUp submitted from an input handler after the outer prompt without deadlocking", async () => {
		harness = await createHarnessWithExtensions({
			responses: ["outer done", "inner done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness?.session.prompt("Inner", { streamingBehavior: "followUp" });
						}
					});
				},
			],
		});

		await within(harness.session.prompt("Outer"));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(2);
		expect(userTexts(harness)).toEqual(["Outer", "Inner"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("preserves submission order for recursive nested followUps inside input handlers", async () => {
		harness = await createHarnessWithExtensions({
			responses: ["outer done", "inner1 done", "inner2 done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness?.session.prompt("Inner1", { streamingBehavior: "followUp" });
						} else if (event.text === "Inner1") {
							await harness?.session.prompt("Inner2", { streamingBehavior: "followUp" });
						}
					});
				},
			],
		});

		await within(harness.session.prompt("Outer"));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(3);
		expect(userTexts(harness)).toEqual(["Outer", "Inner1", "Inner2"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("promotes a nested followUp before concurrent external prompts when outer input is handled", async () => {
		let markInputStarted!: () => void;
		const inputStarted = new Promise<void>((resolve) => {
			markInputStarted = resolve;
		});
		let releaseInput!: () => void;
		const inputGate = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});

		harness = await createHarnessWithExtensions({
			responses: ["inner done", "after done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness?.session.prompt("Inner", { streamingBehavior: "followUp" });
							markInputStarted();
							await inputGate;
							return { action: "handled" };
						}
					});
				},
			],
		});

		const outerPromise = harness.session.prompt("Outer");
		await within(inputStarted);
		const afterPromise = harness.session.prompt("After", { streamingBehavior: "followUp" });
		await delay(10);
		releaseInput();

		await within(Promise.all([outerPromise, afterPromise]));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(2);
		expect(userTexts(harness)).toEqual(["Inner", "After"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("preserves submission order across concurrent prompts even when earlier prompts have slower input handlers", async () => {
		let markFirstStarted!: () => void;
		const firstStarted = new Promise<void>((resolve) => {
			markFirstStarted = resolve;
		});

		harness = await createHarnessWithExtensions({
			responses: ["first done", "second done", "third done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "First") {
							markFirstStarted();
							await delay(40);
						}
					});
				},
			],
		});

		const firstPromise = harness.session.prompt("First");
		await within(firstStarted);
		const secondPromise = harness.session.prompt("Second", { streamingBehavior: "followUp" });
		const thirdPromise = harness.session.prompt("Third", { streamingBehavior: "followUp" });

		await within(Promise.all([firstPromise, secondPromise, thirdPromise]));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(3);
		expect(userTexts(harness)).toEqual(["First", "Second", "Third"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("preserves submission order when the first prompt is handled and subsequent prompts have varying input delays", async () => {
		let markHandledStarted!: () => void;
		const handledStarted = new Promise<void>((resolve) => {
			markHandledStarted = resolve;
		});

		harness = await createHarnessWithExtensions({
			responses: ["second done", "third done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Handled") {
							markHandledStarted();
							await delay(30);
							return { action: "handled" };
						}
						if (event.text === "Second") {
							await delay(30);
						}
					});
				},
			],
		});

		const handledPromise = harness.session.prompt("Handled");
		await within(handledStarted);
		const secondPromise = harness.session.prompt("Second", { streamingBehavior: "followUp" });
		const thirdPromise = harness.session.prompt("Third", { streamingBehavior: "followUp" });

		await within(Promise.all([handledPromise, secondPromise, thirdPromise]));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(2);
		expect(userTexts(harness)).toEqual(["Second", "Third"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("rejects a concurrent plain prompt submitted without streamingBehavior while an earlier prompt is in preflight", async () => {
		let markFirstStarted!: () => void;
		const firstStarted = new Promise<void>((resolve) => {
			markFirstStarted = resolve;
		});

		harness = await createHarnessWithExtensions({
			responses: ["first done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "First") {
							markFirstStarted();
							await delay(30);
						}
					});
				},
			],
		});

		const firstPromise = harness.session.prompt("First");
		await within(firstStarted);
		const secondPromise = expect(harness.session.prompt("Second")).rejects.toThrow(
			"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
		);

		await within(Promise.all([firstPromise, secondPromise]));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(1);
		expect(userTexts(harness)).toEqual(["First"]);
	});

	it("drains multiple nested followUps synchronously and keeps agent_end followUps independent", async () => {
		let agentEndQueued = false;
		harness = await createHarnessWithExtensions({
			responses: ["outer done", "inner1 done", "inner2 done", "inner3 done", "agent_end done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness?.session.prompt("Inner1", { streamingBehavior: "followUp" });
							await harness?.session.prompt("Inner2", { streamingBehavior: "followUp" });
							await harness?.session.prompt("Inner3", { streamingBehavior: "followUp" });
						}
					});
					pi.on("agent_end", async (event) => {
						if (!event.willRetry && !agentEndQueued) {
							agentEndQueued = true;
							await harness?.session.prompt("FromAgentEnd", { streamingBehavior: "followUp" });
						}
					});
				},
			],
		});

		await within(harness.session.prompt("Outer"));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(5);
		expect(userTexts(harness)).toEqual(["Outer", "Inner1", "Inner2", "Inner3", "FromAgentEnd"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("isolates followUps queued inside a nested plain prompt without streamingBehavior", async () => {
		harness = await createHarnessWithExtensions({
			responses: ["inner done", "inner-followup done", "outer done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness?.session.prompt("Inner");
						} else if (event.text === "Inner") {
							await harness?.session.prompt("InnerFollowUp", { streamingBehavior: "followUp" });
						}
					});
				},
			],
		});

		await within(harness.session.prompt("Outer"));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(3);
		expect(userTexts(harness)).toEqual(["Inner", "InnerFollowUp", "Outer"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("reports preflightResult(false) without calling true when a promoted nested prompt fails preparation", async () => {
		const outerPreflight: boolean[] = [];
		const innerPreflight: boolean[] = [];
		harness = await createHarnessWithExtensions({
			responses: ["unused"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness?.session.prompt("Inner", {
								streamingBehavior: "followUp",
								preflightResult: (ok) => innerPreflight.push(ok),
							});
							harness?.authStorage.removeRuntimeApiKey(harness.session.model!.provider);
							return { action: "handled" };
						}
					});
				},
			],
		});

		await expect(
			within(
				harness.session.prompt("Outer", {
					preflightResult: (ok) => outerPreflight.push(ok),
				}),
			),
		).rejects.toThrow(/No API key/);

		expect(innerPreflight).toEqual([true]);
		expect(outerPreflight).toEqual([false]);
		expect(harness.faux.callCount).toBe(0);
	});

	it("delivers an agent_end followUp from a nested plain prompt before returning to the outer prompt", async () => {
		let queuedFromInnerAgentEnd = false;
		harness = await createHarnessWithExtensions({
			responses: ["inner done", "from-inner-agent-end done", "outer done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness?.session.prompt("Inner");
						}
					});
					pi.on("agent_end", async (event) => {
						if (!event.willRetry && !queuedFromInnerAgentEnd) {
							queuedFromInnerAgentEnd = true;
							await harness?.session.prompt("FromInnerAgentEnd", { streamingBehavior: "followUp" });
						}
					});
				},
			],
		});

		await within(harness.session.prompt("Outer"));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(3);
		expect(userTexts(harness)).toEqual(["Inner", "FromInnerAgentEnd", "Outer"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});
});
