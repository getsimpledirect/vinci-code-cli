import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import type { AgentEndEvent, ExtensionFactory } from "../../../src/index.ts";

describe("regression #192: off-branch custom entries keep active leaf", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	it("SessionManager.appendCustomEntry with keepLeaf attaches to parentId without moving leafId", () => {
		const tempDir = join(tmpdir(), `pi-192-sm-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const sessionDir = join(tempDir, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		cleanups.push(() => {
			rmSync(tempDir, { recursive: true, force: true });
		});

		const sm = SessionManager.create(tempDir, sessionDir);
		expect(sm.getBranchRevision()).toBe(0);
		const targetUserId = sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Seed turn" }],
			timestamp: Date.now(),
		});
		const targetAssistantId = sm.appendMessage(fauxAssistantMessage("Seed done"));

		const sourceUserId = sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Source turn" }],
			timestamp: Date.now(),
		});
		const sourceAssistantId = sm.appendMessage(fauxAssistantMessage("Source done"));
		expect(sm.getLeafId()).toBe(sourceAssistantId);
		expect(sm.getBranchRevision()).toBe(0);

		// Navigate back to the seed branch (destination).
		sm.branch(targetAssistantId);
		expect(sm.getLeafId()).toBe(targetAssistantId);
		expect(sm.getBranchRevision()).toBe(1);

		// Appending onto sourceAssistantId with keepLeaf must persist to disk without moving leafId or branchRevision.
		const lateEntryId = sm.appendCustomEntry(
			"vinci-task-outcome",
			{ state: "BLOCKED", reason: "late outcome" },
			{ parentId: sourceAssistantId, keepLeaf: true },
		);

		expect(sm.getLeafId()).toBe(targetAssistantId);
		expect(sm.getBranchRevision()).toBe(1);
		sm.branchWithSummary(sourceAssistantId, "Summary");
		expect(sm.getBranchRevision()).toBe(2);
		sm.resetLeaf();
		expect(sm.getBranchRevision()).toBe(3);
		sm.branch(targetAssistantId);
		expect(sm.getBranchRevision()).toBe(4);
		expect(sm.getBranch().map((e) => e.id)).toEqual([targetUserId, targetAssistantId]);
		expect(sm.getBranch(lateEntryId).map((e) => e.id)).toEqual([
			targetUserId,
			targetAssistantId,
			sourceUserId,
			sourceAssistantId,
			lateEntryId,
		]);

		const lateEntry = sm.getEntry(lateEntryId);
		expect(lateEntry?.parentId).toBe(sourceAssistantId);

		const sessionFile = sm.getSessionFile();
		expect(sessionFile).toBeTruthy();
		const diskIds = readFileSync(sessionFile!, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { id?: string })
			.map((entry) => entry.id);
		expect(diskIds).toContain(lateEntryId);

		expect(() =>
			sm.appendCustomEntry("vinci-task-outcome", { state: "BLOCKED" }, { parentId: "missing-id", keepLeaf: true }),
		).toThrow(/Parent entry missing-id not found/);
	});

	it("AgentSession propagates sourceLeafId on direct and retried agent_end and skips entry_appended on keepLeaf", async () => {
		const tempDir = join(tmpdir(), `pi-192-session-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const sessionDir = join(tempDir, "sessions");
		mkdirSync(sessionDir, { recursive: true });

		const faux = registerFauxProvider({
			api: `faux:192-${Math.random()
				.toString(36)
				.replace(/[^a-z]/g, "")
				.slice(0, 8)}`,
			models: [{ id: "faux-1", reasoning: false }],
		});
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 60_000 },
			compaction: { enabled: false },
		});

		const capturedEndEvents: AgentEndEvent[] = [];
		let savedPi: Parameters<ExtensionFactory>[0] | undefined;

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settingsManager,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi) => {
							savedPi = pi;
							pi.on("agent_end", (event) => {
								capturedEndEvents.push(event);
							});
						},
					],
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
		await runtime.session.bindExtensions({});
		cleanups.push(async () => {
			runtime.session.abortRetry();
			await runtime.dispose();
			faux.unregister();
			rmSync(tempDir, { recursive: true, force: true });
		});

		faux.setResponses([
			fauxAssistantMessage("Direct ok"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." }),
		]);

		// Direct terminal delivery stamps sourceLeafId and sourceBranchRevision to the branch's current state.
		await runtime.session.prompt("Direct turn");
		const directLeafId = runtime.session.sessionManager.getLeafId();
		expect(directLeafId).toBeTruthy();
		expect(capturedEndEvents.at(-1)?.willRetry).toBe(false);
		expect(capturedEndEvents.at(-1)?.sourceLeafId).toBe(directLeafId);
		expect(capturedEndEvents.at(-1)?.sourceBranchRevision).toBe(0);

		// Held retry delivery captures sourceLeafId and sourceBranchRevision when held and delivers them after abortRetry().
		let inRetry = false;
		const unsub = runtime.session.subscribe((ev) => {
			if (ev.type === "auto_retry_start") inRetry = true;
		});
		const retriedPrompt = runtime.session.prompt("Retried turn");
		await vi.waitFor(() => {
			expect(inRetry).toBe(true);
		});
		unsub();
		const retryLeafId = runtime.session.sessionManager.getLeafId();
		expect(retryLeafId).not.toBe(directLeafId);
		runtime.session.abortRetry();
		await retriedPrompt;

		const terminalRetryEvent = capturedEndEvents.at(-1);
		expect(terminalRetryEvent?.willRetry).toBe(false);
		expect(terminalRetryEvent?.sourceLeafId).toBe(retryLeafId);
		expect(terminalRetryEvent?.sourceBranchRevision).toBe(0);

		// Navigate back to directLeafId and verify branch revision advances and keepLeaf skips entry_appended.
		await runtime.session.navigateTree(directLeafId!);
		expect(runtime.session.sessionManager.getBranchRevision()).toBe(1);
		const entryAppendedEvents: string[] = [];
		runtime.session.subscribe((ev) => {
			if (ev.type === "entry_appended") entryAppendedEvents.push(ev.entry.id);
		});
		savedPi?.appendEntry("late-custom", { from: "retry-branch" }, { parentId: retryLeafId, keepLeaf: true });
		expect(runtime.session.sessionManager.getLeafId()).toBe(directLeafId);
		expect(entryAppendedEvents).toEqual([]);
		const lateEntries = runtime.session.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === "late-custom");
		expect(lateEntries).toHaveLength(1);
		expect(lateEntries[0]?.parentId).toBe(retryLeafId);
	});
});
