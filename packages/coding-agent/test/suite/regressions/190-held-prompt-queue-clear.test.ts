/**
 * Regression #190: prompts held during another prompt's preparation must be
 * visible in the queue, clearable via clearQueue(), and restorable to the editor on Esc/abort.
 */

import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { ModelRegistry } from "../../../src/core/model-registry.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import type { ExtensionFactory } from "../../../src/index.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarnessWithExtensions, type Harness } from "../../test-harness.ts";

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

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
			throw new Error(`Timed out after ${timeoutMs}ms`);
		}),
	]);
}

describe("regression #190: held prompts during preparation queue visibility & clearQueue", () => {
	const harnesses: Harness[] = [];
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	it("lists external held steer/followUp prompts in queue getters and queue_update, and cancels them cleanly on clearQueue()", async () => {
		const firstStarted = deferred<void>();
		const releaseFirst = deferred<void>();
		const queueSnapshots: Array<{ steering: string[]; followUp: string[] }> = [];
		const preflightResults: Record<string, boolean[]> = { steer: [], followUp: [], plain: [] };

		const harness = await createHarnessWithExtensions({
			responses: ["first done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "First") {
							firstStarted.resolve();
							await releaseFirst.promise;
						}
					});
				},
			],
		});
		harnesses.push(harness);

		harness.session.subscribe((event) => {
			if (event.type === "queue_update") {
				queueSnapshots.push({ steering: [...event.steering], followUp: [...event.followUp] });
			}
		});

		const firstPromise = harness.session.prompt("First");
		await within(firstStarted.promise);

		expect(harness.session.isStreaming).toBe(false);
		expect(harness.session.isPreparingPrompt).toBe(true);

		const steerPromise = harness.session.prompt("HeldSteer", {
			streamingBehavior: "steer",
			preflightResult: (ok) => preflightResults.steer.push(ok),
		});
		const followUpPromise = harness.session.prompt("HeldFollowUp", {
			streamingBehavior: "followUp",
			preflightResult: (ok) => preflightResults.followUp.push(ok),
		});
		const plainPromise = harness.session.prompt("HeldPlain", {
			preflightResult: (ok) => preflightResults.plain.push(ok),
		});

		expect(harness.session.getSteeringMessages()).toEqual(["HeldSteer"]);
		expect(harness.session.getFollowUpMessages()).toEqual(["HeldFollowUp", "HeldPlain"]);
		expect(harness.session.pendingMessageCount).toBe(3);

		const cleared = harness.session.clearQueue();
		expect(cleared).toEqual({
			steering: ["HeldSteer"],
			followUp: ["HeldFollowUp", "HeldPlain"],
		});
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.session.getFollowUpMessages()).toEqual([]);
		expect(harness.session.pendingMessageCount).toBe(0);
		expect(queueSnapshots.at(-1)).toEqual({ steering: [], followUp: [] });

		releaseFirst.resolve();
		await within(Promise.all([firstPromise, steerPromise, followUpPromise, plainPromise]));
		await within(harness.session.agent.waitForIdle());

		expect(preflightResults).toEqual({ steer: [true], followUp: [true], plain: [true] });
		expect(harness.faux.callCount).toBe(1);
		expect(userTexts(harness)).toEqual(["First"]);
		expect(harness.session.isPreparingPrompt).toBe(false);
	});

	it("does not resubmit cleared external held prompts when the preparing prompt is handled or throws", async () => {
		for (const mode of ["handled", "error"] as const) {
			const firstStarted = deferred<void>();
			const releaseFirst = deferred<void>();

			const harness = await createHarnessWithExtensions({
				responses: ["unused"],
				extensionFactories: [
					(pi) => {
						pi.on("input", async (event) => {
							if (event.text === "First") {
								firstStarted.resolve();
								await releaseFirst.promise;
								if (mode === "handled") {
									return { action: "handled" };
								}
								harness.authStorage.removeRuntimeApiKey(harness.session.model!.provider);
							}
						});
					},
				],
			});
			harnesses.push(harness);

			const firstPromise = harness.session.prompt("First");
			await within(firstStarted.promise);

			const heldFollowUp = harness.session.prompt("SecondFollowUp", { streamingBehavior: "followUp" });
			const heldPlain = harness.session.prompt("ThirdPlain");

			expect(harness.session.getFollowUpMessages()).toEqual(["SecondFollowUp", "ThirdPlain"]);
			const cleared = harness.session.clearQueue();
			expect(cleared).toEqual({
				steering: [],
				followUp: ["SecondFollowUp", "ThirdPlain"],
			});

			releaseFirst.resolve();
			if (mode === "error") {
				await within(expect(firstPromise).rejects.toThrow(/No API key/));
			} else {
				await within(firstPromise);
			}
			await within(Promise.all([heldFollowUp, heldPlain]));
			await within(harness.session.agent.waitForIdle());

			expect(harness.faux.callCount).toBe(0);
			expect(userTexts(harness)).toEqual([]);
			expect(harness.session.pendingMessageCount).toBe(0);
		}
	});

	it("cancels a held prompt cleared while its own async input handler runs after the first prompt starts streaming", async () => {
		const firstStarted = deferred<void>();
		const releaseFirst = deferred<void>();
		const heldInputStarted = deferred<void>();
		const releaseHeldInput = deferred<void>();

		const harness = await createHarnessWithExtensions({
			responses: ["first done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "First") {
							firstStarted.resolve();
							await releaseFirst.promise;
						} else if (event.text === "HeldLate") {
							heldInputStarted.resolve();
							await releaseHeldInput.promise;
						}
					});
				},
			],
		});
		harnesses.push(harness);

		const firstPromise = harness.session.prompt("First");
		await within(firstStarted.promise);

		const heldPromise = harness.session.prompt("HeldLate", { streamingBehavior: "followUp" });
		expect(harness.session.getFollowUpMessages()).toEqual(["HeldLate"]);

		releaseFirst.resolve();
		await within(heldInputStarted.promise);

		// Still visible in queue until it actually finishes expanding/queuing.
		expect(harness.session.getFollowUpMessages()).toEqual(["HeldLate"]);
		const cleared = harness.session.clearQueue();
		expect(cleared).toEqual({ steering: [], followUp: ["HeldLate"] });
		expect(harness.session.pendingMessageCount).toBe(0);

		releaseHeldInput.resolve();
		await within(Promise.all([firstPromise, heldPromise]));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(1);
		expect(userTexts(harness)).toEqual(["First"]);
	});

	it("transitions uncancelled held prompts cleanly without duplicate queue entries and delivers them once", async () => {
		const firstStarted = deferred<void>();
		const releaseFirst = deferred<void>();
		const queueSnapshots: Array<{ steering: string[]; followUp: string[] }> = [];

		const harness = await createHarnessWithExtensions({
			responses: ["first done", "second done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "First") {
							firstStarted.resolve();
							await releaseFirst.promise;
						}
					});
				},
			],
		});
		harnesses.push(harness);

		harness.session.subscribe((event) => {
			if (event.type === "queue_update") {
				queueSnapshots.push({ steering: [...event.steering], followUp: [...event.followUp] });
			}
		});

		const firstPromise = harness.session.prompt("First");
		await within(firstStarted.promise);

		const secondPromise = harness.session.prompt("Second", { streamingBehavior: "followUp" });
		expect(harness.session.getFollowUpMessages()).toEqual(["Second"]);

		releaseFirst.resolve();
		await within(Promise.all([firstPromise, secondPromise]));
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(2);
		expect(userTexts(harness)).toEqual(["First", "Second"]);
		for (const snapshot of queueSnapshots) {
			expect(snapshot.followUp.filter((text) => text === "Second").length).toBeLessThanOrEqual(1);
		}
	});

	it("exposes and cancels nested deferred prompts queued inside input handlers (both ready and mid-expansion)", async () => {
		const readyToClear = deferred<void>();
		const releaseSlowExpansion = deferred<void>();
		const releaseOuter = deferred<void>();

		const harness = await createHarnessWithExtensions({
			responses: ["outer done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness.session.prompt("NestedReady", { streamingBehavior: "followUp" });
							const slowNested = harness.session.prompt("NestedSlow", { streamingBehavior: "steer" });
							await delay(0);
							readyToClear.resolve();
							await releaseOuter.promise;
							await slowNested;
							return { action: "handled" };
						}
						if (event.text === "NestedSlow") {
							await releaseSlowExpansion.promise;
						}
					});
				},
			],
		});
		harnesses.push(harness);

		const outerPromise = harness.session.prompt("Outer");
		await within(readyToClear.promise);

		expect(harness.session.getFollowUpMessages()).toEqual(["NestedReady"]);
		expect(harness.session.getSteeringMessages()).toEqual(["NestedSlow"]);
		expect(harness.session.pendingMessageCount).toBe(2);

		const cleared = harness.session.clearQueue();
		expect(cleared).toEqual({
			steering: ["NestedSlow"],
			followUp: ["NestedReady"],
		});
		expect(harness.session.pendingMessageCount).toBe(0);

		releaseSlowExpansion.resolve();
		releaseOuter.resolve();
		await within(outerPromise);
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(0);
		expect(userTexts(harness)).toEqual([]);
	});

	it("clears remaining nested prompts without double-counting when one nested prompt is promoted after handled outer", async () => {
		const promotedPreparing = deferred<void>();
		const releasePromoted = deferred<void>();

		const harness = await createHarnessWithExtensions({
			responses: ["inner1 done"],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "Outer") {
							await harness.session.prompt("Inner1", { streamingBehavior: "followUp" });
							await harness.session.prompt("Inner2", { streamingBehavior: "followUp" });
							return { action: "handled" };
						}
					});
					pi.on("before_agent_start", async (event) => {
						if (event.prompt === "Inner1") {
							promotedPreparing.resolve();
							await releasePromoted.promise;
						}
					});
				},
			],
		});
		harnesses.push(harness);

		const outerPromise = harness.session.prompt("Outer");
		await within(promotedPreparing.promise);

		// Inner1 has already been promoted; only Inner2 remains queued and clearable.
		expect(harness.session.getFollowUpMessages()).toEqual(["Inner2"]);
		expect(harness.session.clearQueue()).toEqual({ steering: [], followUp: ["Inner2"] });
		expect(harness.session.pendingMessageCount).toBe(0);

		releasePromoted.resolve();
		await within(outerPromise);
		await within(harness.session.agent.waitForIdle());

		expect(harness.faux.callCount).toBe(1);
		expect(userTexts(harness)).toEqual(["Inner1"]);
	});

	async function createInteractiveMode(extensionFactory: ExtensionFactory, responses: string[]) {
		const tempDir = join(tmpdir(), `pi-190-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const sessionDir = join(tempDir, "sessions");
		mkdirSync(sessionDir, { recursive: true });

		const fauxApi = `faux:held-prompt-${Math.random()
			.toString(36)
			.replace(/[^a-z]/g, "")
			.slice(0, 8)}`;
		const faux = registerFauxProvider({
			api: fauxApi,
			models: [{ id: "faux-1", reasoning: false }],
		});
		faux.setResponses(responses.map((text) => fauxAssistantMessage(text)));

		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false },
		});

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settingsManager,
				resourceLoaderOptions: {
					extensionFactories: [extensionFactory],
					noExtensions: true,
					noContextFiles: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};

		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir, sessionDir),
		});

		const terminal = new VirtualTerminal(80, 24);
		const mode = new InteractiveMode(runtime, { terminal, manageProcessSignals: false });
		await mode.init();

		const postInitFaux = registerFauxProvider({
			api: fauxApi,
			models: [{ id: "faux-1", reasoning: false }],
		});
		postInitFaux.setResponses(responses.map((text) => fauxAssistantMessage(text)));

		cleanups.push(async () => {
			mode.stop();
			await runtime.dispose();
			postInitFaux.unregister();
			faux.unregister();
			rmSync(tempDir, { recursive: true, force: true });
		});

		return { runtime, mode, faux: postInitFaux };
	}

	it("restores a held prompt submitted during preparation to the editor on Esc and prevents it from running", async () => {
		for (const firstAction of ["normal", "handled"] as const) {
			const firstStarted = deferred<void>();
			const releaseFirst = deferred<void>();

			const { runtime, mode, faux } = await createInteractiveMode(
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text === "First") {
							firstStarted.resolve();
							await releaseFirst.promise;
							if (firstAction === "handled") {
								return { action: "handled" };
							}
						}
					});
				},
				["first done"],
			);

			const internals = mode as unknown as {
				defaultEditor: {
					onSubmit?: (text: string) => Promise<void> | void;
					onEscape?: () => void;
					getText(): string;
					setText(text: string): void;
				};
				handleFollowUp(): Promise<void>;
				pendingUserInputs: string[];
			};

			const firstPrompt = runtime.session.prompt("First");
			await within(firstStarted.promise);

			// Submit a steer (Enter) and a followUp (Alt+Enter) while First is preparing.
			const submitHeld = internals.defaultEditor.onSubmit?.("TakeMeBackSteer");
			internals.defaultEditor.setText("TakeMeBackFollowUp");
			const followUpHeld = internals.handleFollowUp();

			// Held prompts went through session.prompt, not pendingUserInputs, so they are queue-visible.
			expect(internals.pendingUserInputs).toEqual([]);
			expect(runtime.session.getSteeringMessages()).toEqual(["TakeMeBackSteer"]);
			expect(runtime.session.getFollowUpMessages()).toEqual(["TakeMeBackFollowUp"]);
			expect(runtime.session.pendingMessageCount).toBe(2);

			// Pressing Esc during preparation restores both held prompts to the editor and cancels them.
			internals.defaultEditor.onEscape?.();
			expect(internals.defaultEditor.getText()).toBe("TakeMeBackSteer\n\nTakeMeBackFollowUp");
			expect(runtime.session.pendingMessageCount).toBe(0);
			expect(runtime.session.getSteeringMessages()).toEqual([]);
			expect(runtime.session.getFollowUpMessages()).toEqual([]);

			releaseFirst.resolve();
			await within(Promise.all([firstPrompt, submitHeld, followUpHeld]));
			await within(runtime.session.agent.waitForIdle());

			expect(faux.state.callCount).toBe(firstAction === "handled" ? 0 : 1);
			const userMessages = runtime.session.messages
				.filter((m) => m.role === "user")
				.map((m) =>
					typeof m.content === "string"
						? m.content
						: m.content
								.filter((p): p is { type: "text"; text: string } => p.type === "text")
								.map((p) => p.text)
								.join(""),
				);
			expect(userMessages).toEqual(firstAction === "handled" ? [] : ["First"]);
		}
	});
});
