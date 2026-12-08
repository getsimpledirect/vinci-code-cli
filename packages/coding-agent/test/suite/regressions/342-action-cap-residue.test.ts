import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
	getVinciAutomationStop,
	requestVinciAutomationStop,
} from "../../../../../vinci/extensions/lib/control.ts";
import { clearVinciHardStop } from "../../../../../vinci/extensions/lib/hard-stop.ts";
import {
	addVinciSourceOwnershipCandidates,
	resetVinciSourceOwnership,
} from "../../../../../vinci/extensions/lib/source-ownership-state.ts";
import { getVinciTaskOutcome, setVinciTaskOutcome } from "../../../../../vinci/extensions/lib/task-outcome.ts";
import {
	getVinciVerificationState,
	recordVinciMutation,
	recordVinciVerification,
	recordVinciVerificationRecovery,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import loopbreak, { TURN_CALL_CEILING } from "../../../../../vinci/extensions/vinci-loopbreak.ts";
import receipt from "../../../../../vinci/extensions/vinci-receipt.ts";
import renderExtension from "../../../../../vinci/extensions/vinci-render.ts";
import verification from "../../../../../vinci/extensions/vinci-verification.ts";
import type { ToolDefinition } from "../../../src/core/extensions/types.ts";
import { createBashTool } from "../../../src/core/tools/bash.ts";
import { createEditTool } from "../../../src/core/tools/edit.ts";
import { createReadTool } from "../../../src/core/tools/read.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "../harness.ts";

function stripAnsi(text: string): string {
	return text.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function createFakeTui() {
	return { requestRender() {} } as never;
}

function initDisposableGitRepo(dir: string): string {
	execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
	mkdirSync(join(dir, "pkg", "src"), { recursive: true });
	mkdirSync(join(dir, "test"), { recursive: true });
	writeFileSync(join(dir, "pkg", "src", "app.mjs"), "export function add(a, b) {\n  return a - b;\n}\n", "utf8");
	writeFileSync(
		join(dir, "test", "focused.test.mjs"),
		[
			'import assert from "node:assert/strict";',
			'import test from "node:test";',
			'import { add } from "../pkg/src/app.mjs";',
			'test("adds numbers", () => {',
			"  assert.equal(add(2, 3), 5);",
			"});",
			"",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "disposable-342", private: true, scripts: { test: "node --test test/focused.test.mjs" } }),
		"utf8",
	);
	execFileSync("git", ["add", "package.json", "pkg/src/app.mjs", "test/focused.test.mjs"], {
		cwd: dir,
		stdio: "ignore",
	});
	execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
	return dir;
}

function createDisposableGitRepo(): string {
	return initDisposableGitRepo(mkdtempSync(join(tmpdir(), "vinci-342-repo-")));
}

function createLoopbreakFixture(cwd: string) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const controls: Array<{ message: { customType: string; content: string; display: boolean }; options: unknown }> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd,
		sessionManager: { getSessionId: () => "session-342", getBranch: () => [] },
		ui: {
			notify(message: string, level = "info") {
				notifications.push({ message, level });
			},
		},
		abort() {},
	};
	loopbreak({
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			if (!handlers[name]) handlers[name] = [];
			handlers[name].push(fn);
		},
		sendMessage(message: { customType: string; content: string; display: boolean }, options: unknown) {
			controls.push({ message, options });
		},
		registerCommand() {},
		registerTool() {},
		appendEntry() {},
	} as never);
	const emit = async (name: string, event: unknown) => {
		let last: unknown;
		for (const fn of handlers[name] ?? []) {
			const res = await fn(event, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};
	return {
		ctx,
		controls,
		notifications,
		async start(text: string, options: { source?: string; streamingBehavior?: string } = {}) {
			await emit("input", {
				text,
				source: options.source ?? "interactive",
				streamingBehavior: options.streamingBehavior,
			});
			await emit("agent_start", {});
		},
		call(toolName: string, input: unknown) {
			return emit("tool_call", { toolName, input }) as Promise<{ block?: boolean; reason?: string } | undefined>;
		},
		result(toolName: string, input: unknown, text: string, isError: boolean) {
			return emit("tool_result", {
				toolName,
				input,
				content: [{ type: "text", text }],
				details: {},
				isError,
			});
		},
		narrate(text: string) {
			return emit("message_end", {
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [{ type: "text", text }],
				},
			});
		},
	};
}

interface BoundInteractiveMode {
	runtimeHost: unknown;
	ui: unknown;
	compactionQueuedMessages: unknown[];
	editor: { getText: () => string; setText: (text: string) => void; onAction: () => void };
	defaultEditor: unknown;
	createExtensionUIContext: () => unknown;
	setupAutocompleteProvider: () => void;
	setupExtensionShortcuts: () => void;
	showLoadedResources: () => void;
	showStartupNoticesIfNeeded: () => void;
	updatePendingMessagesDisplay: () => void;
	showExtensionError: (path: string, event: string, error: unknown) => void;
	setupKeyHandlers: () => void;
	bindCurrentSessionExtensions: () => Promise<void>;
}

async function bindInteractive(harness: Harness): Promise<BoundInteractiveMode> {
	const mode = Object.create(InteractiveMode.prototype) as BoundInteractiveMode;
	let editorText = "";
	Object.assign(mode, {
		runtimeHost: { session: harness.session },
		ui: { requestRender() {} },
		compactionQueuedMessages: [],
		editor: {
			getText: () => editorText,
			setText: (text: string) => {
				editorText = text;
			},
			onAction() {},
		},
		createExtensionUIContext: () => ({
			notify() {},
			setWidget() {},
			setWorkingMessage() {},
			setWorkingIndicator() {},
		}),
		setupAutocompleteProvider() {},
		setupExtensionShortcuts() {},
		showLoadedResources() {},
		showStartupNoticesIfNeeded() {},
		updatePendingMessagesDisplay() {},
		showExtensionError(path: string, event: string, error: unknown) {
			throw new Error(`${path} failed in ${event}: ${String(error)}`);
		},
	});
	mode.defaultEditor = mode.editor;
	mode.setupKeyHandlers();
	await mode.bindCurrentSessionExtensions();
	return mode;
}

describe("Issue #342: action-cap residue regressions", () => {
	const tempDirs: string[] = [];
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		clearVinciHardStop("session-342");
		resetVinciSourceOwnership();
		resetVinciVerificationState();
		setVinciTaskOutcome(undefined);
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	it("(1a) displays the real failure category for failed git status in collapsed and expanded views", () => {
		vi.stubEnv("VINCI_CODE", "1");
		initTheme("dark");
		let bashResultRenderer:
			| ((
					result: unknown,
					options: { expanded: boolean; isPartial: boolean },
					thm: typeof theme,
					ctx: { isError: boolean; expanded: boolean },
			  ) => { render(width: number): string[] })
			| undefined;
		renderExtension({
			registerTool(def: { name: string; renderResult?: typeof bashResultRenderer }) {
				if (def.name === "bash") bashResultRenderer = def.renderResult;
			},
			on() {},
		} as never);
		expect(bashResultRenderer).toBeDefined();

		const renderCollapsed = (result: { content: Array<{ type: "text"; text: string }>; details?: unknown }) => {
			const component = bashResultRenderer!(result, { expanded: false, isPartial: false }, theme, {
				isError: true,
				expanded: false,
			});
			return stripAnsi(component.render(120).join("\n"));
		};

		expect(
			renderCollapsed({
				content: [
					{
						type: "text",
						text: "fatal: not a git repository (or any of the parent directories): .git\n\nCommand exited with code 128",
					},
				],
				details: {},
			}),
		).toMatch(/not a git repository/i);

		expect(
			renderCollapsed({
				content: [
					{
						type: "text",
						text: "sandbox-exec: sandbox_apply: Operation not permitted\n\nCommand exited with code 1",
					},
				],
				details: { sandboxDenied: true },
			}),
		).toMatch(/sandbox denied/i);

		const bashToolDef: ToolDefinition = {
			name: "bash",
			label: "bash",
			description: "bash",
			parameters: createBashTool(process.cwd()).parameters,
			async execute() {
				return { content: [], details: {} };
			},
			renderResult: (result, options, thm, ctx) =>
				bashResultRenderer!(result, options, thm, ctx as { isError: boolean; expanded: boolean }) as never,
		};
		const comp = new ToolExecutionComponent(
			"bash",
			"call-status-repeat",
			{ command: "git status --porcelain" },
			{},
			bashToolDef,
			createFakeTui(),
			process.cwd(),
		);
		comp.setExpanded(false);
		comp.updateResult(
			{
				content: [{ type: "text", text: "Vinci paused a repeated action to try another approach." }],
				details: { vinciBlocked: true },
				isError: true,
			},
			false,
		);
		const collapsedBlocked = stripAnsi(comp.render(120).join("\n"));
		expect(collapsedBlocked).toMatch(/repeat detector/i);

		comp.setExpanded(true);
		const expandedBlocked = stripAnsi(comp.render(120).join("\n"));
		expect(expandedBlocked).toContain("Vinci paused this action before it ran.");
		expect(expandedBlocked).toMatch(/repeat detector/i);
	});

	it("(1b & 1c) does not repeat an unchanged failed git status and emits no second stale stop after the cap", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Check repo state and update file");

		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			const r = await f.call("edit", { path: `file-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
			expect(r).toBeUndefined();
		}

		const statusCmd = { command: "git status --porcelain" };
		const first = await f.call("bash", statusCmd);
		expect(first).toBeUndefined();
		await f.result(
			"bash",
			statusCmd,
			"fatal: not a git repository (or any of the parent directories): .git\n\nCommand exited with code 128",
			true,
		);

		const second = await f.call("bash", statusCmd);
		expect(second?.block).toBe(true);
		const third = await f.call("bash", statusCmd);
		expect(third?.block).toBe(true);

		const capStop = await f.call("bash", { command: "node -e 'process.exit(0)'" });
		expect(capStop?.block).toBe(true);
		const stopBeforeRepeat = getVinciAutomationStop();
		expect(stopBeforeRepeat.stopped).toBe(true);
		expect(stopBeforeRepeat.reason).toMatch(/limit of 25 actions/);

		const loopStopsAtCap = f.controls.filter((entry) => entry.message.customType === "vinci-loop-stop").length;
		const afterCapFourth = await f.call("bash", statusCmd);
		expect(afterCapFourth?.block).toBe(true);

		const stopAfterRepeat = getVinciAutomationStop();
		expect(stopAfterRepeat.reason).toBe(stopBeforeRepeat.reason);
		const loopStopsAfter = f.controls.filter((entry) => entry.message.customType === "vinci-loop-stop").length;
		expect(loopStopsAfter).toBe(loopStopsAtCap);
	});

	it("(2a & 2c) allows read-only compound cd && sed -n past pre-mutation runway and names blocker+next step when genuinely blocked", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Inspect pkg/src/app.mjs and fix add");

		for (let i = 0; i < 11; i++) {
			await f.call("bash", { command: `probe-step-${i}` });
			await f.narrate(
				`Inspecting repository step ${i} to find the exact owning source function. ${"detail ".repeat(30)}`,
			);
		}

		const compoundRead = await f.call("bash", { command: "cd pkg && sed -n '1,10p' src/app.mjs" });
		expect(compoundRead).toBeUndefined();

		const genuineBlock = await f.call("bash", { command: "node -e 'console.log(1)'" });
		expect(genuineBlock?.block).toBe(true);
		expect(genuineBlock?.reason).toContain("Vinci reserved the remaining actions for implementation or an answer.");
		expect(genuineBlock?.reason).toMatch(/blocker:/i);
		expect(genuineBlock?.reason).toMatch(/next:/i);
	});

	it("(2b & 3) after cap + continue, preserves prior mutation state, allows compound reads, and requires passing focused check (not git status)", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		vi.stubEnv("VINCI_NO_SANDBOX", "1");

		const executedCommands: string[] = [];
		let repoDir = "";
		const lazyRead: AgentTool = {
			...(createReadTool(process.cwd()) as unknown as AgentTool),
			execute(id, params, signal, onUpdate) {
				return (createReadTool(repoDir) as unknown as AgentTool).execute(id, params, signal, onUpdate);
			},
		};
		const lazyEdit: AgentTool = {
			...(createEditTool(process.cwd()) as unknown as AgentTool),
			execute(id, params, signal, onUpdate) {
				return (createEditTool(repoDir) as unknown as AgentTool).execute(id, params, signal, onUpdate);
			},
		};
		const lazyBash: AgentTool = {
			...(createBashTool(process.cwd()) as unknown as AgentTool),
			execute(id, params, signal, onUpdate) {
				executedCommands.push(String((params as { command?: unknown }).command ?? ""));
				return (createBashTool(repoDir) as unknown as AgentTool).execute(id, params, signal, onUpdate);
			},
		};
		const harness = await createHarness({
			tools: [lazyRead, lazyEdit, lazyBash],
			initialActiveToolNames: ["read", "edit", "bash"],
			extensionFactories: [verification, loopbreak, receipt],
			settings: { retry: { enabled: false }, compaction: { enabled: false }, steeringMode: "all" },
		});
		harnesses.push(harness);
		repoDir = initDisposableGitRepo(harness.tempDir);
		const repo = repoDir;
		await bindInteractive(harness);

		// Drive Turn 1: edit pkg/src/app.mjs with a still-buggy implementation, fail focused test, then hit 25-action cap.
		const turn1Responses = [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"edit",
						{
							path: "pkg/src/app.mjs",
							edits: [{ oldText: "return a - b;", newText: "return a * b;" }],
						},
						{ id: "t1-edit-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[fauxToolCall("bash", { command: "node --test test/focused.test.mjs" }, { id: "t1-fail-check" })],
				{ stopReason: "toolUse" },
			),
			...Array.from({ length: 23 }, (_, index) =>
				fauxAssistantMessage(
					[
						fauxToolCall(
							"edit",
							{
								path: "pkg/src/app.mjs",
								edits: [
									{
										oldText: index % 2 === 0 ? "return a * b;" : "return a / b;",
										newText: index % 2 === 0 ? "return a / b;" : "return a * b;",
									},
								],
							},
							{ id: `t1-cap-${index}` },
						),
					],
					{ stopReason: "toolUse" },
				),
			),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"edit",
						{
							path: "pkg/src/app.mjs",
							edits: [{ oldText: "return a / b;", newText: "return a + b;" }],
						},
						{ id: "t1-cap-26" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Stopped at cap."),
		];

		// Turn 2 after continue: tries 11 compound sed -n reads + git status (not passing!),
		// then verification recovery forces rerun_check/passing check after fixing the bug.
		const turn2Responses = [
			...Array.from({ length: 11 }, (_, index) =>
				fauxAssistantMessage(
					[
						{
							type: "text",
							text: `Inspecting failure clue ${index} in the continued turn before touching anything. ${"detail ".repeat(30)}`,
						},
						fauxToolCall(
							"bash",
							{ command: `cd pkg && sed -n '1,${index + 2}p' src/app.mjs` },
							{ id: `t2-inspect-${index}` },
						),
					],
					{ stopReason: "toolUse" },
				),
			),
			fauxAssistantMessage([fauxToolCall("bash", { command: "git status --porcelain" }, { id: "t2-git-status" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Checked git status and everything looks clean."),
			// Verification recovery followUp should trigger because git status does NOT satisfy the failed focused check!
			fauxAssistantMessage(
				[
					fauxToolCall(
						"edit",
						{
							path: "pkg/src/app.mjs",
							edits: [
								{
									oldText: "return a / b;",
									newText: "return a + b;",
								},
							],
						},
						{ id: "t2-fix" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("rerun_check", {}, { id: "t2-rerun" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Fixed add and verified with the focused test."),
		];

		harness.setResponses([...turn1Responses, ...turn2Responses]);

		let submittedContinue = false;
		let assistantCount = 0;
		const closingIndex = turn1Responses.length;
		const unsub = harness.session.agent.subscribe(async (event) => {
			if (event.type === "message_start" && event.message.role === "assistant") {
				assistantCount++;
			}
			if (
				!submittedContinue &&
				assistantCount >= closingIndex &&
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "text_delta"
			) {
				submittedContinue = true;
				await harness.session.prompt("continue", { streamingBehavior: "steer" });
			}
		});

		try {
			await harness.session.prompt(`Work in ${repo} and fix add in pkg/src/app.mjs.`);
		} finally {
			unsub();
		}

		expect(submittedContinue).toBe(true);
		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		const reservedRefusal = toolResults.find((m) =>
			m.content.some(
				(c) =>
					c.type === "text" &&
					c.text.includes("Vinci reserved the remaining actions for implementation or an answer."),
			),
		);
		expect(reservedRefusal).toBeUndefined();
		expect(executedCommands).toContain("git status --porcelain");
		expect(getVinciVerificationState().status).toBe("passed");
		expect(getVinciTaskOutcome()?.state).toBe("DONE");
	});

	it("(3b) after cap + continue, running git status without passing the pending check does not mark DONE", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		vi.stubEnv("VINCI_NO_SANDBOX", "1");

		let repoDir = "";
		const lazyRead: AgentTool = {
			...(createReadTool(process.cwd()) as unknown as AgentTool),
			execute(id, params, signal, onUpdate) {
				return (createReadTool(repoDir) as unknown as AgentTool).execute(id, params, signal, onUpdate);
			},
		};
		const lazyEdit: AgentTool = {
			...(createEditTool(process.cwd()) as unknown as AgentTool),
			execute(id, params, signal, onUpdate) {
				return (createEditTool(repoDir) as unknown as AgentTool).execute(id, params, signal, onUpdate);
			},
		};
		const lazyBash: AgentTool = {
			...(createBashTool(process.cwd()) as unknown as AgentTool),
			execute(id, params, signal, onUpdate) {
				return (createBashTool(repoDir) as unknown as AgentTool).execute(id, params, signal, onUpdate);
			},
		};
		const harness = await createHarness({
			tools: [lazyRead, lazyEdit, lazyBash],
			initialActiveToolNames: ["read", "edit", "bash"],
			extensionFactories: [verification, loopbreak, receipt],
			settings: { retry: { enabled: false }, compaction: { enabled: false }, steeringMode: "all" },
		});
		harnesses.push(harness);
		repoDir = initDisposableGitRepo(harness.tempDir);
		await bindInteractive(harness);

		const turn1Responses = [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"edit",
						{ path: "pkg/src/app.mjs", edits: [{ oldText: "return a - b;", newText: "return a * b;" }] },
						{ id: "t1-e" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[fauxToolCall("bash", { command: "node --test test/focused.test.mjs" }, { id: "t1-f" })],
				{ stopReason: "toolUse" },
			),
			...Array.from({ length: 24 }, (_, index) =>
				fauxAssistantMessage(
					[
						fauxToolCall(
							"edit",
							{
								path: "pkg/src/app.mjs",
								edits: [
									{
										oldText: index % 2 === 0 ? "return a * b;" : "return a / b;",
										newText: index % 2 === 0 ? "return a / b;" : "return a * b;",
									},
								],
							},
							{ id: `t1-c-${index}` },
						),
					],
					{ stopReason: "toolUse" },
				),
			),
			fauxAssistantMessage("Stopped at cap."),
		];
		const turn2Responses = [
			fauxAssistantMessage([fauxToolCall("bash", { command: "git status --porcelain" }, { id: "t2-status" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("I checked git status."),
			fauxAssistantMessage("Still did not rerun the check."),
			fauxAssistantMessage("Still did not rerun the check."),
		];

		harness.setResponses([...turn1Responses, ...turn2Responses]);
		let submittedContinue = false;
		let assistantCount = 0;
		const unsub = harness.session.agent.subscribe(async (event) => {
			if (event.type === "message_start" && event.message.role === "assistant") assistantCount++;
			if (
				!submittedContinue &&
				assistantCount >= turn1Responses.length &&
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "text_delta"
			) {
				submittedContinue = true;
				await harness.session.prompt("continue", { streamingBehavior: "steer" });
			}
		});
		try {
			await harness.session.prompt("Fix add and verify.");
		} finally {
			unsub();
		}

		expect(submittedContinue).toBe(true);
		const stateAfter = getVinciVerificationState();
		expect(["failed", "stale"]).toContain(stateAfter.status);
		expect(stateAfter.variant === "normal" ? stateAfter.requiredCommand : "").toBe(
			"node --test test/focused.test.mjs",
		);
		expect(getVinciTaskOutcome()?.state).toBe("BLOCKED");
	});

	it("(2d) skips implementation reservation when request forbids edits or ownership candidate matches cd+sed", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const readOnlyPrompt =
			"This is a read-only verification request: you must not edit, write, stage, commit, restore, or remove any project file. Inspect and verify.";
		const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: repo,
			sessionManager: {
				getSessionId: () => "session-342-ro",
				getBranch: () => [
					{
						type: "message",
						message: { role: "user", content: [{ type: "text", text: readOnlyPrompt }] },
					},
				],
			},
			ui: { notify() {} },
			abort() {},
		};
		loopbreak({
			on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
				if (!handlers[name]) handlers[name] = [];
				handlers[name].push(fn);
			},
			sendMessage() {},
			registerCommand() {},
			registerTool() {},
			appendEntry() {},
		} as never);
		for (const fn of handlers.input ?? []) await fn({ text: readOnlyPrompt, source: "interactive" }, ctx);
		for (const fn of handlers.agent_start ?? []) await fn({}, ctx);

		for (let i = 0; i < 12; i++) {
			let res: unknown;
			for (const fn of handlers.tool_call ?? [])
				res = await fn({ toolName: "bash", input: { command: `probe-${i}` } }, ctx);
			expect(res).toBeUndefined();
		}

		const f = createLoopbreakFixture(repo);
		await f.start("Inspect pending source candidate");
		addVinciSourceOwnershipCandidates(["pkg/src/untracked-candidate.mjs"]);
		for (let i = 0; i < 11; i++) {
			await f.call("bash", { command: `ownership-probe-${i}` });
		}
		const ownershipSed = await f.call("bash", { command: "cd pkg && sed -n '1,10p' src/untracked-candidate.mjs" });
		expect(ownershipSed).toBeUndefined();
	});

	it("(3c) continue after an automation stop resets exhausted recoveryAttempts so pending check can resume", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: process.cwd(),
			sessionManager: { getSessionId: () => "session-342-rec", getBranch: () => [] },
			ui: { notify() {}, setWidget() {}, setWorkingMessage() {}, setWorkingIndicator() {} },
			abort() {},
		};
		verification({
			on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
				if (!handlers[name]) handlers[name] = [];
				handlers[name].push(fn);
			},
			sendMessage() {},
			registerCommand() {},
			registerTool() {},
			appendEntry() {},
		} as never);

		resetVinciVerificationState();
		recordVinciMutation();
		recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
		recordVinciVerificationRecovery();
		recordVinciVerificationRecovery();
		const beforeContinue = getVinciVerificationState();
		expect(beforeContinue.variant === "normal" ? beforeContinue.recoveryAttempts : -1).toBe(2);
		requestVinciAutomationStop("Vinci reached the limit of 25 actions allowed in one turn before finishing.");

		for (const fn of handlers.input ?? []) await fn({ text: "continue", source: "interactive" }, ctx);
		const afterContinue = getVinciVerificationState();
		expect(afterContinue.variant === "normal" ? afterContinue.recoveryAttempts : -1).toBe(0);
	});
});
