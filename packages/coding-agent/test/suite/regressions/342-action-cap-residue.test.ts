import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
	isPendingVinciSourceOwnershipInspection,
	isReadOnlySedScript,
	pendingVinciSourceOwnershipPaths,
	resetAnsiCUnicodeProbeCacheForTests,
	resetVinciSourceOwnership,
	resolveDefaultProbeShell,
	sanitizedShellProbeEnv,
	setDefaultProbeBashPathsForTests,
	splitQuotedShellSegments,
} from "../../../../../vinci/extensions/lib/source-ownership-state.ts";
import {
	buildVinciTaskOutcome,
	getVinciTaskOutcome,
	partialVerificationLine,
	setVinciTaskOutcome,
} from "../../../../../vinci/extensions/lib/task-outcome.ts";
import {
	chainHasSourcedSegment,
	isReplayableChainCommand,
	VINCI_VERIFICATION_SCHEMA_VERSION,
} from "../../../../../vinci/extensions/lib/verification-contract.ts";
import {
	getVinciRequiredCheckStatus,
	getVinciVerificationState,
	hydrateVinciVerificationState,
	recordVinciMutation,
	recordVinciVerification,
	recordVinciVerificationRecovery,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import loopbreak, {
	READ_ONLY_NAVIGATION_CEILING,
	TURN_CALL_CEILING,
} from "../../../../../vinci/extensions/vinci-loopbreak.ts";
import receipt from "../../../../../vinci/extensions/vinci-receipt.ts";
import renderExtension from "../../../../../vinci/extensions/vinci-render.ts";
import scope from "../../../../../vinci/extensions/vinci-scope.ts";
import todo from "../../../../../vinci/extensions/vinci-todo.ts";
import { bashLooksMutating } from "../../../../../vinci/extensions/vinci-undo.ts";
import verification, {
	isBenignPreparationSegment,
	isPipeFilteredDirectVerifier,
} from "../../../../../vinci/extensions/vinci-verification.ts";
import type { ToolDefinition } from "../../../src/core/extensions/types.ts";
import { createBashTool } from "../../../src/core/tools/bash.ts";
import { createEditTool } from "../../../src/core/tools/edit.ts";
import { createReadTool } from "../../../src/core/tools/read.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.ts";
import { getShellConfig, setUnixDefaultBashPathForTests } from "../../../src/utils/shell.ts";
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

function createLoopbreakFixture(
	cwd: string,
	options: {
		beforeExtensions?: Array<(pi: never) => void>;
		extraExtensions?: Array<(pi: never) => void>;
		extraCtx?: Record<string, unknown>;
	} = {},
) {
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
		...options.extraCtx,
	};
	const piApi = {
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			if (!handlers[name]) handlers[name] = [];
			handlers[name].push(fn);
		},
		sendMessage(message: { customType: string; content: string; display: boolean }, opts: unknown) {
			controls.push({ message, options: opts });
		},
		registerCommand() {},
		registerTool() {},
		appendEntry() {},
	};
	for (const ext of options.beforeExtensions ?? []) ext(piApi as never);
	loopbreak(piApi as never);
	for (const ext of options.extraExtensions ?? []) ext(piApi as never);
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
		async start(text: string, opts: { source?: string; streamingBehavior?: string } = {}) {
			await emit("input", {
				text,
				source: opts.source ?? "interactive",
				streamingBehavior: opts.streamingBehavior,
			});
			await emit("agent_start", {});
		},
		async call(toolName: string, input: unknown) {
			for (const fn of handlers.tool_call ?? []) {
				const res = (await fn({ toolName, input }, ctx)) as { block?: boolean; reason?: string } | undefined;
				if (res?.block) return res;
			}
			return undefined;
		},
		result(toolName: string, input: unknown, text: string, isError: boolean, details: unknown = {}) {
			return emit("tool_result", {
				toolName,
				input,
				content: [{ type: "text", text }],
				details,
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

	it("(1b & 1c) action cap overrides prior repeat firm stop and suppresses all post-cap repeat interventions (1st, 2nd, 3rd)", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);

		// Ordering A: cap fires FIRST, then failed-read repeats trigger interventions 1, 2, and 3.
		// None of the 3 repeat interventions may send recovery guidance, notify UI, arm advisor exemption,
		// request a model completion via getUnstuck, or overwrite the latched action-cap reason.
		const getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const, apiKey: "unused" }));
		const capFirst = createLoopbreakFixture(repo, {
			extraCtx: {
				model: { id: "vinci-mezzo", name: "Vinci Mezzo" },
				modelRegistry: { getApiKeyAndHeaders, find: () => undefined },
			},
		});
		await capFirst.start("Check repo state and update file");
		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			expect(
				await capFirst.call("edit", { path: `cap-first-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] }),
			).toBeUndefined();
		}
		const capRefusal = await capFirst.call("bash", { command: "node -e 'process.exit(0)'" });
		expect(capRefusal?.block).toBe(true);
		const stopAtCap = getVinciAutomationStop();
		expect(stopAtCap.stopped).toBe(true);
		expect(stopAtCap.reason).toMatch(/limit of 25 actions/);

		const controlsAtCap = capFirst.controls.length;
		const notificationsAtCap = capFirst.notifications.length;

		const statusCmd = { command: "git status --porcelain" };
		expect(await capFirst.call("bash", statusCmd)).toBeUndefined();
		await capFirst.result(
			"bash",
			statusCmd,
			"fatal: not a git repository (or any of the parent directories): .git\n\nCommand exited with code 128",
			true,
		);

		// 1st, 2nd, and 3rd repeat interventions after the cap:
		// All three must return the authoritative action-cap stop reason (never "try another approach" / "reconsidered").
		const repeat1 = await capFirst.call("bash", statusCmd);
		const repeat2 = await capFirst.call("bash", statusCmd);
		const repeat3 = await capFirst.call("bash", statusCmd);
		for (const repeatBlock of [repeat1, repeat2, repeat3]) {
			expect(repeatBlock?.block).toBe(true);
			expect(repeatBlock?.reason).toMatch(/reached the limit of 25 actions/i);
			expect(repeatBlock?.reason).not.toMatch(/try another approach|reconsidered|stopped a repeated action/i);
		}
		expect(capFirst.controls.length).toBe(controlsAtCap);
		expect(capFirst.notifications.length).toBe(notificationsAtCap);
		expect(getApiKeyAndHeaders).not.toHaveBeenCalled();
		// Post-cap repeat must not arm the advisor ceiling exemption either.
		const postCapAdvisor = await capFirst.call("advisor", { question: "what next?" });
		const postCapCouncil = await capFirst.call("convene_council", { question: "what next?" });
		expect(postCapAdvisor?.block).toBe(true);
		expect(postCapAdvisor?.reason).toMatch(/reached the limit of 25 actions/i);
		expect(postCapCouncil?.block).toBe(true);
		expect(postCapCouncil?.reason).toMatch(/reached the limit of 25 actions/i);
		expect(getVinciAutomationStop().reason).toBe(stopAtCap.reason);

		// Ordering C: repeat BEFORE the cap arms the advisor exemption, then the action cap fires on a non-advisor call.
		// Once the cap has fired, the pre-cap armed exemption must be cleared so neither advisor nor convene_council runs.
		clearVinciAutomationStop();
		const armedBeforeCap = createLoopbreakFixture(repo);
		await armedBeforeCap.start("Check repo state and update file");
		expect(await armedBeforeCap.call("bash", statusCmd)).toBeUndefined();
		await armedBeforeCap.result("bash", statusCmd, "fatal: not a git repository", true);
		const preCapRepeat = await armedBeforeCap.call("bash", statusCmd); // arms fixationAdvisorExemption before cap
		expect(preCapRepeat?.block).toBe(true);
		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			expect(
				await armedBeforeCap.call("edit", {
					path: `armed-before-cap-${i}.ts`,
					edits: [{ oldText: "a", newText: "b" }],
				}),
			).toBeUndefined();
		}
		const armedCapHit = await armedBeforeCap.call("bash", { command: "node -e 'process.exit(0)'" });
		expect(armedCapHit?.block).toBe(true);
		expect(armedCapHit?.reason).toMatch(/reached the limit of 25 actions/i);
		const blockedAdvisorAfterCap = await armedBeforeCap.call("advisor", { question: "still allowed?" });
		expect(blockedAdvisorAfterCap?.block).toBe(true);
		expect(blockedAdvisorAfterCap?.reason).toMatch(/reached the limit of 25 actions/i);
		const blockedCouncilAfterCap = await armedBeforeCap.call("convene_council", { question: "still allowed?" });
		expect(blockedCouncilAfterCap?.block).toBe(true);
		expect(blockedCouncilAfterCap?.reason).toMatch(/reached the limit of 25 actions/i);

		// Ordering B: repeat firm stop fires FIRST (interventions 1, 2, 3), then action cap fires.
		// The cap refusal must override the latched repeat reason with the authoritative action-cap reason.
		clearVinciAutomationStop();
		const repeatFirst = createLoopbreakFixture(repo);
		await repeatFirst.start("Check repo state and update file");
		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			expect(
				await repeatFirst.call("edit", { path: `repeat-first-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] }),
			).toBeUndefined();
		}
		expect(await repeatFirst.call("bash", statusCmd)).toBeUndefined();
		await repeatFirst.result(
			"bash",
			statusCmd,
			"fatal: not a git repository (or any of the parent directories): .git\n\nCommand exited with code 128",
			true,
		);
		expect((await repeatFirst.call("bash", statusCmd))?.block).toBe(true); // 1st intervention
		expect((await repeatFirst.call("bash", statusCmd))?.block).toBe(true); // 2nd intervention
		expect((await repeatFirst.call("bash", statusCmd))?.block).toBe(true); // 3rd intervention -> firmBlock!
		expect(getVinciAutomationStop().stopped).toBe(true);
		expect(getVinciAutomationStop().reason).toMatch(/repeating the same action/i);

		const capAfterRepeat = await repeatFirst.call("bash", { command: "node -e 'process.exit(0)'" });
		expect(capAfterRepeat?.block).toBe(true);
		const stopAfterCap = getVinciAutomationStop();
		expect(stopAfterCap.stopped).toBe(true);
		expect(stopAfterCap.reason).toMatch(/limit of 25 actions/);

		// Subsequent repeat after cap must not emit another vinci-loop-stop or overwrite the cap reason.
		const loopStopsAtCap = repeatFirst.controls.filter(
			(entry) => entry.message.customType === "vinci-loop-stop",
		).length;
		expect((await repeatFirst.call("bash", statusCmd))?.block).toBe(true);
		expect(getVinciAutomationStop().reason).toBe(stopAfterCap.reason);
		expect(repeatFirst.controls.filter((entry) => entry.message.customType === "vinci-loop-stop").length).toBe(
			loopStopsAtCap,
		);
	});

	it("(1d) blocks an unchanged repeated failed read even when an earlier call with the same command succeeded", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Inspect git status and update file");

		const statusCmd = { command: "git status --porcelain" };
		// 1. First call succeeds.
		expect(await f.call("bash", statusCmd)).toBeUndefined();
		await f.result("bash", statusCmd, " M pkg/src/app.mjs", false);

		// 2. Second identical call fails with different output (result-aware reset deletes `seen`).
		expect(await f.call("bash", statusCmd)).toBeUndefined();
		await f.result(
			"bash",
			statusCmd,
			"fatal: not a git repository (or any of the parent directories): .git\n\nCommand exited with code 128",
			true,
		);

		// 3. Third identical call with no intervening mutation MUST be blocked immediately.
		const repeatedFail = await f.call("bash", statusCmd);
		expect(repeatedFail?.block).toBe(true);

		// Positive control: after a real edit succeeds, git status is allowed again.
		const editInput = { path: "pkg/src/app.mjs", edits: [{ oldText: "return a - b;", newText: "return a + b;" }] };
		expect(await f.call("edit", editInput)).toBeUndefined();
		await f.result("edit", editInput, "Updated pkg/src/app.mjs", false);
		expect(await f.call("bash", statusCmd)).toBeUndefined();
	});

	it("(2e) rejects shell variable expansion in sed read-only allowlist while allowing single-quoted and escaped literals", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Inspect pkg/src/app.mjs");

		// Spend the full action budget so any command NOT exempted as read-only hits TURN_CALL_CEILING.
		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			expect(await f.call("edit", { path: `cap-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] })).toBeUndefined();
		}

		// Safe literal read-only sed forms stay exempted.
		expect(await f.call("bash", { command: "sed -n '$p' pkg/src/app.mjs" })).toBeUndefined();
		expect(await f.call("bash", { command: "sed -n '1,20p' pkg/src/app.mjs" })).toBeUndefined();
		expect(await f.call("bash", { command: "cd pkg && sed -n '1,20p' src/app.mjs" })).toBeUndefined();
		expect(await f.call("bash", { command: 'sed -n "1,20p" pkg/src/app.mjs' })).toBeUndefined();
		expect(await f.call("bash", { command: 'sed -n "\\$p" pkg/src/app.mjs' })).toBeUndefined();

		// Double-quoted or unquoted `$` expressions trigger shell expansion and MUST NOT be exempted.
		for (const unsafeCommand of [
			'sed -n "$p" pkg/src/app.mjs',
			'sed -n "1,$p" pkg/src/app.mjs',
			`sed -n "\${p}" pkg/src/app.mjs`,
			'sed -n "\\\\$p" pkg/src/app.mjs',
			"sed -n $p pkg/src/app.mjs",
			'cd pkg && sed -n "$p" src/app.mjs',
		]) {
			const blocked = await f.call("bash", { command: unsafeCommand });
			expect(blocked?.block, `expected shell expansion command to hit action cap: ${unsafeCommand}`).toBe(true);
			expect(blocked?.reason, `expected action-cap refusal for: ${unsafeCommand}`).toMatch(/limit of 25 actions/);
		}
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

		// Turn 2 after continue:
		// 1) 8 distinct `read` calls BEFORE any Turn 2 edit hit `calls >= PRE_MUTATION_STEER` (8)
		//    without taking the read-only bash early return, directly exercising restored
		//    `mutationSucceeded = true` (without restoration, call 8 emits `vinci-source-ownership`).
		// 2) Compound `cd pkg && sed -n` reads also remain allowed.
		// 3) `git status` does not satisfy the pending check, so verification recovery triggers
		//    `t2-fix` + `rerun_check` and closes DONE.
		const turn2ReadCalls = [
			{ path: "pkg/src/app.mjs", offset: 1, limit: 1 },
			{ path: "pkg/src/app.mjs", offset: 2, limit: 1 },
			{ path: "pkg/src/app.mjs", offset: 3, limit: 1 },
			{ path: "test/focused.test.mjs", offset: 1, limit: 1 },
			{ path: "test/focused.test.mjs", offset: 2, limit: 1 },
			{ path: "test/focused.test.mjs", offset: 3, limit: 1 },
			{ path: "test/focused.test.mjs", offset: 4, limit: 1 },
			{ path: "package.json", offset: 1, limit: 1 },
		];
		const turn2Responses = [
			...turn2ReadCalls.map((readInput, index) =>
				fauxAssistantMessage([fauxToolCall("read", readInput, { id: `t2-read-${index + 1}` })], {
					stopReason: "toolUse",
				}),
			),
			...Array.from({ length: 3 }, (_, index) =>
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
		const preMutationReservedRefusal = toolResults.find((m) =>
			m.content.some(
				(c) =>
					c.type === "text" &&
					c.text.includes("Vinci reserved the remaining actions for implementation or an answer."),
			),
		);
		expect(preMutationReservedRefusal).toBeUndefined();
		// Restored mutation pacing MUST prevent pre-mutation ownership steering on the 8 Turn 2 reads
		// before `t2-fix` runs. Removing `mutationSucceeded = continueWithPriorMutation` causes
		// `vinci-source-ownership` to fire on `t2-read-8` and fails this assertion.
		const ownershipSteers = harness.session.messages.filter(
			(m) =>
				(m as { role?: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === "vinci-source-ownership",
		);
		expect(ownershipSteers).toHaveLength(0);
		expect(executedCommands).toContain("git status --porcelain");
		expect(getVinciVerificationState().status).toBe("passed");
		expect(getVinciTaskOutcome()?.state).toBe("DONE");
	});

	it("(2g) after cap + continue, post-mutation inspection pacing triggers BEFORE any new Turn 2 edit", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Fix add in pkg/src/app.mjs");

		// Simulate Turn 1 mutation + verification state recorded before hitting the action cap.
		recordVinciMutation();
		recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			expect(await f.call("edit", { path: `t1-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] })).toBeUndefined();
		}
		expect((await f.call("bash", { command: "node -e 'process.exit(0)'" }))?.block).toBe(true);

		// Typed interactive continue starts Turn 2 with restored mutation pacing (`mutationSucceeded = true`).
		await f.start("continue", { source: "interactive" });

		// Before ANY new edit in Turn 2, 3 non-read-only probes are allowed and the 4th MUST hit
		// the post-mutation verification reserve (not pre-mutation runway, which only starts at call 11).
		for (let i = 1; i <= 3; i++) {
			expect(await f.call("bash", { command: `node -e "console.log('probe-${i}')"` })).toBeUndefined();
		}
		const fourthProbe = await f.call("bash", { command: `node -e "console.log('probe-4')"` });
		expect(fourthProbe?.block).toBe(true);
		expect(fourthProbe?.reason).toContain(
			"Vinci reserved the remaining actions for verification or the final answer.",
		);
		expect(fourthProbe?.reason).toContain("node --test test/focused.test.mjs");
		expect(f.controls.some((c) => c.message.customType === "vinci-post-mutation-runway")).toBe(true);
		expect(f.controls.some((c) => c.message.customType === "vinci-source-ownership")).toBe(false);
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
		expect(afterContinue.variant === "normal" ? afterContinue.status : "none").toBe("failed");

		// Isolated wasStopped check with 1 prior recovery attempt (not exhausted) and mid-stream queued continue.
		recordVinciVerificationRecovery();
		const oneAttempt = getVinciVerificationState();
		expect(oneAttempt.variant === "normal" ? oneAttempt.recoveryAttempts : -1).toBe(1);
		requestVinciAutomationStop("Vinci stopped this turn.");
		for (const fn of handlers.input ?? []) {
			await fn({ text: "continue", source: "interactive", streamingBehavior: "followUp" }, ctx);
		}
		expect(getVinciAutomationStop().stopped).toBe(true);
		for (const fn of handlers.message_start ?? []) {
			await fn(
				{ message: { role: "user", content: [{ type: "text", text: "continue" }] }, inputSource: "interactive" },
				ctx,
			);
		}
		expect(getVinciAutomationStop().stopped).toBe(false);
		const afterMidStream = getVinciVerificationState();
		expect(afterMidStream.variant === "normal" ? afterMidStream.status : "none").toBe("failed");
		expect(afterMidStream.variant === "normal" ? afterMidStream.recoveryAttempts : -1).toBe(0);
	});

	it("(2f) admitted cd && sed ownership read satisfies pending ownership on success (not failure) and unblocks edits", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Fix add in pkg/src/app.mjs");

		// Register pending dependency-ownership candidate and exhaust pre-mutation runway.
		addVinciSourceOwnershipCandidates(["pkg/src/app.mjs"]);
		for (let i = 0; i < 11; i++) {
			await f.call("bash", { command: `ownership-runway-${i}` });
		}

		// Edit before reading the candidate is blocked by vinci-scope's ownership checkpoint.
		const editInput = { path: "pkg/src/app.mjs", edits: [{ oldText: "return a - b;", newText: "return a + b;" }] };
		const blockedBeforeRead = await f.call("edit", editInput);
		expect(blockedBeforeRead?.block).toBe(true);
		expect(blockedBeforeRead?.reason).toMatch(/inspect the remaining tracked source candidates/i);

		// Negative control: unsafe double-quoted $ expansion sed is neither admitted nor recorded.
		const unsafeCmd = { command: 'cd pkg && sed -n "$p" src/app.mjs' };
		const blockedUnsafe = await f.call("bash", unsafeCmd);
		expect(blockedUnsafe?.block).toBe(true);
		await f.result("bash", unsafeCmd, "export function add(a, b) {", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs"]);

		// Negative control: a FAILED cd && sed read does NOT satisfy ownership, so edit stays blocked.
		const sedCmd = { command: "cd pkg && sed -n '1,10p' src/app.mjs" };
		expect(await f.call("bash", sedCmd)).toBeUndefined();
		await f.result("bash", sedCmd, "sed: src/app.mjs: No such file or directory", true);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs"]);
		const blockedAfterFailedSed = await f.call("edit", editInput);
		expect(blockedAfterFailedSed?.block).toBe(true);
		expect(blockedAfterFailedSed?.reason).toMatch(/inspect the remaining tracked source candidates/i);

		// Positive path: a SUCCEEDING cd && sed read (using -e form) satisfies ownership and unblocks the edit.
		const sedSuccessCmd = { command: "cd pkg && sed -n -e '1,10p' src/app.mjs" };
		expect(await f.call("bash", sedSuccessCmd)).toBeUndefined();
		await f.result("bash", sedSuccessCmd, "export function add(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
		expect(await f.call("edit", editInput)).toBeUndefined();
	});

	it("(1e) lookup/navigation cap uses a distinct lookup-limit label instead of repeat detector", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		initTheme("dark");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);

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

		const f = createLoopbreakFixture(repo);
		await f.start("Inspect repository history");
		for (let i = 1; i <= READ_ONLY_NAVIGATION_CEILING; i++) {
			expect(await f.call("bash", { command: `git diff HEAD~${i} -- pkg/src/app.mjs` })).toBeUndefined();
		}
		const overBudgetCmd = {
			command: `git diff HEAD~${READ_ONLY_NAVIGATION_CEILING + 1} -- pkg/src/app.mjs`,
		};
		const bashToolDef: ToolDefinition = {
			name: "bash",
			label: "bash",
			description: "bash",
			parameters: createBashTool(repo).parameters,
			async execute() {
				return { content: [], details: {} };
			},
			renderResult: (result, options, thm, ctx) =>
				bashResultRenderer!(result, options, thm, ctx as { isError: boolean; expanded: boolean }) as never,
		};
		// 1st, 2nd, AND 3rd over-budget bash lookup attempts must ALL return and render `lookup limit`, never `repeat detector`.
		for (let attempt = 1; attempt <= 3; attempt++) {
			const lookupCapBlock = await f.call("bash", overBudgetCmd);
			expect(lookupCapBlock?.block, `attempt ${attempt} should block`).toBe(true);
			expect(lookupCapBlock?.reason, `attempt ${attempt} should report lookup limit`).toMatch(
				/reached the limit of \d+ read-only lookups/i,
			);
			expect(lookupCapBlock?.reason, `attempt ${attempt} must not report repeat refusal`).not.toMatch(
				/paused a repeated action|stopped a repeated action|try another approach|reconsidered/i,
			);

			const lookupComp = new ToolExecutionComponent(
				"bash",
				`call-lookup-cap-${attempt}`,
				overBudgetCmd,
				{},
				bashToolDef,
				createFakeTui(),
				repo,
			);
			lookupComp.setExpanded(false);
			lookupComp.updateResult(
				{
					content: [{ type: "text", text: lookupCapBlock!.reason! }],
					details: { vinciBlocked: true },
					isError: true,
				},
				false,
			);
			const collapsedLookup = stripAnsi(lookupComp.render(120).join("\n"));
			expect(collapsedLookup, `collapsed attempt ${attempt}`).toMatch(/lookup limit/i);
			expect(collapsedLookup, `collapsed attempt ${attempt}`).not.toMatch(/repeat detector/i);

			lookupComp.setExpanded(true);
			const expandedLookup = stripAnsi(lookupComp.render(120).join("\n"));
			expect(expandedLookup, `expanded attempt ${attempt}`).toContain(
				"Vinci paused this action before it ran. (lookup limit)",
			);
			expect(expandedLookup, `expanded attempt ${attempt}`).not.toMatch(/repeat detector/i);
		}

		// Contrast: structured `read` lookup cap also renders lookup limit across 1st, 2nd, and 3rd attempts, never repeat detector.
		const fRead = createLoopbreakFixture(repo);
		await fRead.start("Inspect many files");
		for (let i = 1; i <= READ_ONLY_NAVIGATION_CEILING; i++) {
			expect(await fRead.call("read", { path: `file-${i}.ts` })).toBeUndefined();
		}
		for (let attempt = 1; attempt <= 3; attempt++) {
			const readLookupCap = await fRead.call("read", { path: `file-${READ_ONLY_NAVIGATION_CEILING + 1}.ts` });
			expect(readLookupCap?.block, `read attempt ${attempt} should block`).toBe(true);
			expect(readLookupCap?.reason, `read attempt ${attempt} should report lookup limit`).toMatch(
				/reached the limit of \d+ read-only lookups/i,
			);
			expect(readLookupCap?.reason, `read attempt ${attempt} must not report identical lookup repeat`).not.toMatch(
				/paused this identical lookup/i,
			);
			const readComp = new ToolExecutionComponent(
				"read",
				`call-read-lookup-cap-${attempt}`,
				{ path: `file-${READ_ONLY_NAVIGATION_CEILING + 1}.ts` },
				{},
				undefined,
				createFakeTui(),
				repo,
			);
			readComp.updateResult(
				{
					content: [{ type: "text", text: readLookupCap!.reason! }],
					details: { vinciBlocked: true },
					isError: true,
				},
				false,
			);
			const renderedReadLookup = stripAnsi(readComp.render(120).join("\n"));
			expect(renderedReadLookup, `read render attempt ${attempt}`).toContain(
				"Vinci paused this action before it ran. (lookup limit)",
			);
			expect(renderedReadLookup, `read render attempt ${attempt}`).not.toMatch(/repeat detector/i);
		}
	});

	it("(2h) cd && sed / cd && cat on pkg/src/app.mjs clears ONLY pkg/src/app.mjs and leaves src/app.mjs pending", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export function rootAdd(a, b) {\n  return a - b;\n}\n", "utf8");
		execFileSync("git", ["add", "src/app.mjs"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add root src/app.mjs"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Fix add in src/app.mjs");

		addVinciSourceOwnershipCandidates(["pkg/src/app.mjs", "src/app.mjs"]);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		// Reading pkg/src/app.mjs via cd pkg && sed must clear ONLY pkg/src/app.mjs, NOT src/app.mjs.
		const pkgSed = { command: "cd pkg && sed -n '1,10p' src/app.mjs" };
		expect(await f.call("bash", pkgSed)).toBeUndefined();
		await f.result("bash", pkgSed, "export function add(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		// Re-checking pkg/src/app.mjs does not match pending src/app.mjs.
		expect(isPendingVinciSourceOwnershipInspection("bash", pkgSed, repo)).toBe(false);

		// cd pkg && cat src/app.mjs also must NOT clear src/app.mjs.
		const pkgCat = { command: "cd pkg && cat src/app.mjs" };
		expect(await f.call("bash", pkgCat)).toBeUndefined();
		await f.result("bash", pkgCat, "export function add(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		// Editing src/app.mjs remains blocked while src/app.mjs is still pending.
		const editRoot = { path: "src/app.mjs", edits: [{ oldText: "return a - b;", newText: "return a + b;" }] };
		const blockedEdit = await f.call("edit", editRoot);
		expect(blockedEdit?.block).toBe(true);
		expect(blockedEdit?.reason).toContain("src/app.mjs");

		// Reading src/app.mjs itself (even via absolute path) clears the remaining candidate and unblocks the edit.
		const absRead = { path: join(repo, "src", "app.mjs") };
		expect(isPendingVinciSourceOwnershipInspection("read", absRead, repo)).toBe(true);
		await f.result("read", absRead, "export function rootAdd(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
		expect(await f.call("edit", editRoot)).toBeUndefined();
	});

	it("(1f) failed-read guard preserves whitespace inside quoted shell arguments so distinct files do not collide", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		writeFileSync(join(repo, "a  b.ts"), "export const doubleSpace = 2;\n", "utf8");
		writeFileSync(join(repo, "a b.ts"), "export const singleSpace = 1;\n", "utf8");
		execFileSync("git", ["add", "a  b.ts", "a b.ts"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add spaced filenames"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo);
		await f.start("Inspect spaced files");

		// Single-quoted: failed read of 'a  b.ts' blocks exact retry (and unquoted-space dodge),
		// but MUST NOT block first read of 'a b.ts'.
		const failSingle = { command: "cat 'a  b.ts'" };
		expect(await f.call("bash", failSingle)).toBeUndefined();
		await f.result("bash", failSingle, "cat: a  b.ts: Permission denied", true);

		expect((await f.call("bash", failSingle))?.block).toBe(true);
		expect((await f.call("bash", { command: "cat   'a  b.ts'" }))?.block).toBe(true);
		expect(await f.call("bash", { command: "cat 'a b.ts'" })).toBeUndefined();

		// Double-quoted: failed read of "a  b.ts" MUST NOT block first read of "a b.ts".
		const failDouble = { command: 'cat "a  b.ts"' };
		expect(await f.call("bash", failDouble)).toBeUndefined();
		await f.result("bash", failDouble, "cat: a  b.ts: Permission denied", true);

		expect((await f.call("bash", failDouble))?.block).toBe(true);
		expect(await f.call("bash", { command: 'cat "a b.ts"' })).toBeUndefined();
	});

	it("(1g) post-cap 3rd identical structured read returns authoritative action-cap stop instead of lookup-repeat wording", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Check repo state and update file");

		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			const editInput = { path: `read-cap-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] };
			expect(await f.call("edit", editInput)).toBeUndefined();
			if (i === 1) await f.result("edit", editInput, `Updated read-cap-${i}.ts`, false);
		}
		const capRefusal = await f.call("bash", { command: "node -e 'process.exit(0)'" });
		expect(capRefusal?.block).toBe(true);
		expect(capRefusal?.reason).toMatch(/limit of 25 actions/i);

		const controlsAtCap = f.controls.length;
		const readTarget = { path: "pkg/src/app.mjs", offset: 1, limit: 10 };
		expect(await f.call("read", readTarget)).toBeUndefined();
		expect(await f.call("read", readTarget)).toBeUndefined();
		const thirdRead = (await f.call("read", readTarget)) as
			| { block?: boolean; reason?: string; vinciActionLimitStop?: unknown }
			| undefined;
		expect(thirdRead?.block).toBe(true);
		expect(thirdRead?.reason).toMatch(/limit of 25 actions/i);
		expect(thirdRead?.reason).not.toMatch(/paused this identical lookup|other path\/offset/i);
		expect(thirdRead?.vinciActionLimitStop).toBeDefined();
		expect(f.controls.length).toBe(controlsAtCap);
	});

	it("(2i) fallback shell ownership parser never applies skipped cd after ||", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export function rootAdd(a, b) {\n  return a - b;\n}\n", "utf8");
		execFileSync("git", ["add", "src/app.mjs"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add root src/app.mjs for || guard"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Inspect root app.mjs without false pkg credit");

		addVinciSourceOwnershipCandidates(["pkg/src/app.mjs", "src/app.mjs"]);
		const skippedCdCat = { command: "true || cd pkg; cat src/app.mjs" };
		expect(await f.call("bash", skippedCdCat)).toBeUndefined();
		await f.result("bash", skippedCdCat, "export function rootAdd(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		const skippedOrCat = { command: "true || cat src/app.mjs" };
		expect(await f.call("bash", skippedOrCat)).toBeUndefined();
		await f.result("bash", skippedOrCat, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		const subshellCd = { command: "(true; cd pkg; true); cat src/app.mjs" };
		expect(await f.call("bash", subshellCd)).toBeUndefined();
		await f.result("bash", subshellCd, "export function rootAdd(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		const multilineOrCd = { command: "true ||\ncd pkg\ncat src/app.mjs" };
		expect(await f.call("bash", multilineOrCd)).toBeUndefined();
		await f.result("bash", multilineOrCd, "export function rootAdd(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		const subshellAndCd = { command: "(true && cd pkg && true) && cat src/app.mjs" };
		expect(await f.call("bash", subshellAndCd)).toBeUndefined();
		await f.result("bash", subshellAndCd, "export function rootAdd(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		const commentedOrCd = { command: "true || # comment\ncd pkg\ncat src/app.mjs" };
		expect(await f.call("bash", commentedOrCd)).toBeUndefined();
		await f.result("bash", commentedOrCd, "export function rootAdd(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		// Trailing ; / \n / || discarding && short-circuit must never credit skipped && RHS reads.
		const skippedAndNewline = { command: "false && # note\ncat src/app.mjs\ntrue" };
		expect(await f.call("bash", skippedAndNewline)).toBeUndefined();
		await f.result("bash", skippedAndNewline, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		const skippedAndOr = { command: "false && cat src/app.mjs || true" };
		expect(await f.call("bash", skippedAndOr)).toBeUndefined();
		await f.result("bash", skippedAndOr, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs", "src/app.mjs"]);

		// Nested comments inside subshells, brace groups, or function bodies must not poison dir tracking.
		const nestedCommentSubshell = { command: "(true # cd pkg\n) && cat src/app.mjs" };
		expect(await f.call("bash", nestedCommentSubshell)).toBeUndefined();
		await f.result("bash", nestedCommentSubshell, "export function rootAdd(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs"]);

		// Trailing # comment must not strip read-only sed inspection credit after cd.
		const commentedSed = { command: "cd pkg && sed -n '1,10p' src/app.mjs # inspect" };
		expect(await f.call("bash", commentedSed)).toBeUndefined();
		await f.result("bash", commentedSed, "export function add(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
	});

	it("(2k) fallback brace-group comments do not poison dir tracking on trailing cd && sed", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Check brace-group comment fallback ownership");
		addVinciSourceOwnershipCandidates(["pkg/src/app.mjs"]);
		const braceCommentedSed = { command: "{ true # cd nope\n} && cd pkg && sed -n '1,10p' src/app.mjs # inspect" };
		expect(await f.call("bash", braceCommentedSed)).toBeUndefined();
		await f.result("bash", braceCommentedSed, "export function add(a, b) {\n  return a - b;\n}", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
	});

	it("(2j) loopbreak repeat detection keeps comment-ending newlines distinct from inline comment text", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Check comment newline normalization in loopbreak");

		const inlineComment = { command: "echo ready # note echo ready" };
		expect(await f.call("bash", inlineComment)).toBeUndefined();
		await f.result("bash", inlineComment, "ready", false);
		expect(await f.call("bash", inlineComment)).toBeUndefined();
		await f.result("bash", inlineComment, "ready", false);

		// A comment terminated by \n executes the second command and must NOT collide with inline comment text.
		const newlineCommand = { command: "echo ready # note\necho ready" };
		expect(await f.call("bash", newlineCommand)).toBeUndefined();
		await f.result("bash", newlineCommand, "ready\nready", false);

		// Identical command with indentation after the newline matches and trips on the 3rd repeat.
		const indentedNewlineCommand = { command: "echo ready # note\n  echo ready" };
		expect(await f.call("bash", indentedNewlineCommand)).toBeUndefined();
		await f.result("bash", indentedNewlineCommand, "ready\nready", false);
		expect((await f.call("bash", newlineCommand))?.block).toBe(true);
	});

	it("(2l) does not credit skipped reads after comments, inside compound blocks, early-quitting multi-file sed, or cd /", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Check r7 ownership & loopbreak edge cases");

		addVinciSourceOwnershipCandidates(["src/app.mjs", "etc/hosts"]);

		// 1a. Comment before newline + `true` skips the `&& cat`, must NOT credit `src/app.mjs`.
		const commentedAndTrue = { command: "false && cat src/app.mjs # inspect\ntrue" };
		expect(await f.call("bash", commentedAndTrue)).toBeUndefined();
		await f.result("bash", commentedAndTrue, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs", "etc/hosts"]);

		// 1b. Trailing sed comment followed by another command must NOT credit skipped sed.
		const commentedSedAndTrue = { command: "false && sed -n '1p' src/app.mjs # note\ntrue" };
		expect(await f.call("bash", commentedSedAndTrue)).toBeUndefined();
		await f.result("bash", commentedSedAndTrue, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs", "etc/hosts"]);

		// 1c. Backgrounded && lists must NOT credit skipped or unawaited reads.
		const bgSkippedCat = { command: "false && # note\ncat src/app.mjs &" };
		expect(await f.call("bash", bgSkippedCat)).toBeUndefined();
		await f.result("bash", bgSkippedCat, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs", "etc/hosts"]);

		const bgChainCat = { command: "cat src/app.mjs && true &" };
		expect(await f.call("bash", bgChainCat)).toBeUndefined();
		await f.result("bash", bgChainCat, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs", "etc/hosts"]);

		// 1d. Escaped space before # inside brace group is NOT a comment, so cd pkg is preserved.
		const escapedHashBraceCd = { command: "{ : word\\ #tag; cd pkg\n} && cat src/app.mjs" };
		expect(await f.call("bash", escapedHashBraceCd)).toBeUndefined();
		await f.result("bash", escapedHashBraceCd, "export const pkg = true;", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs", "etc/hosts"]);

		// 1e. Conditional `if false; then ... fi` block must NOT credit skipped `cat`.
		const ifFalseCat = { command: "if false; then\ncat src/app.mjs\nfi" };
		expect(await f.call("bash", ifFalseCat)).toBeUndefined();
		await f.result("bash", ifFalseCat, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs", "etc/hosts"]);

		// 2. Multi-file early-quitting `sed` must NOT credit later unread operands.
		const quitSed = { command: "sed -n '1p;1q' README.md src/app.mjs" };
		expect(await f.call("bash", quitSed)).toBeUndefined();
		await f.result("bash", quitSed, "header", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs", "etc/hosts"]);

		// 3. `cd /` updates dirPrefix to `/` so `cat etc/hosts` reads `/etc/hosts`, NOT project `etc/hosts`.
		const cdRootCat = { command: "cd / && cat etc/hosts" };
		expect(await f.call("bash", cdRootCat)).toBeUndefined();
		await f.result("bash", cdRootCat, "127.0.0.1 localhost", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs", "etc/hosts"]);

		// Control: an unconditional single-file read STILL satisfies the checkpoint.
		const actualCat = { command: "cat src/app.mjs" };
		expect(await f.call("bash", actualCat)).toBeUndefined();
		await f.result("bash", actualCat, "export const x = 1;", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["etc/hosts"]);
	});

	it("(2m) loopbreak repeat detection keeps ordinary command-separating newlines distinct from spaces", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Check ordinary newline separation in loopbreak");

		const spaceCmd = { command: "echo ready echo ready" };
		expect(await f.call("bash", spaceCmd)).toBeUndefined();
		await f.result("bash", spaceCmd, "ready echo ready", false);
		expect(await f.call("bash", spaceCmd)).toBeUndefined();
		await f.result("bash", spaceCmd, "ready echo ready", false);

		// Separate command after newline must NOT collide with single-line spaceCmd.
		const newlineCmd = { command: "echo ready\necho ready" };
		expect(await f.call("bash", newlineCmd)).toBeUndefined();
		await f.result("bash", newlineCmd, "ready\nready", false);

		// Same multiline command with extra indent still matches and blocks on the 3rd identical repeat.
		const indentedCmd = { command: "echo ready\n  echo ready" };
		expect(await f.call("bash", indentedCmd)).toBeUndefined();
		await f.result("bash", indentedCmd, "ready\nready", false);
		expect((await f.call("bash", newlineCmd))?.block).toBe(true);

		// Post-comment newlines also stay distinct from spaces.
		const commentedLines = { command: "echo x # note\necho a\necho b" };
		const commentedSpaces = { command: "echo x # note\necho a echo b" };
		expect(await f.call("bash", commentedLines)).toBeUndefined();
		await f.result("bash", commentedLines, "x\na\nb", false);
		expect(await f.call("bash", commentedLines)).toBeUndefined();
		await f.result("bash", commentedLines, "x\na\nb", false);
		expect(await f.call("bash", commentedSpaces)).toBeUndefined();
		await f.result("bash", commentedSpaces, "x\na echo b", false);

		// Space after escaped newline separates arguments and must NOT collapse with unspaced form.
		const escapedNewlineSpaced = { command: "echo a\\\n b" };
		const escapedNewlineJoined = { command: "echo a\\\nb" };
		expect(await f.call("bash", escapedNewlineSpaced)).toBeUndefined();
		await f.result("bash", escapedNewlineSpaced, "a b", false);
		expect(await f.call("bash", escapedNewlineSpaced)).toBeUndefined();
		await f.result("bash", escapedNewlineSpaced, "a b", false);
		expect(await f.call("bash", escapedNewlineJoined)).toBeUndefined();
		await f.result("bash", escapedNewlineJoined, "ab", false);
	});

	it("(2n) excludes heredoc bodies and truncated tool outputs from dependency-ownership inspection credit", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export const x = 1;\n", "utf8");
		execFileSync("git", ["add", "src/app.mjs"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add src/app.mjs"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Fix bug safely");
		addVinciSourceOwnershipCandidates(["src/app.mjs"]);

		// Heredoc body must never be treated as a real shell command (including inside subshells).
		const heredocNoop = { command: ": <<'EOF'\ncat src/app.mjs\nEOF" };
		expect(await f.call("bash", heredocNoop)).toBeUndefined();
		await f.result("bash", heredocNoop, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		const subshellHeredoc = { command: "(\n: <<'EOF'\n); cat src/app.mjs\nEOF\n)" };
		expect(await f.call("bash", subshellHeredoc)).toBeUndefined();
		await f.result("bash", subshellHeredoc, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		// Truncated read and bash outputs can hide the candidate completely and must not credit it.
		const truncatedRead = { path: "src/app.mjs" };
		await f.result("read", truncatedRead, "[Line 1 is 30KB, exceeds 24KB limit.]", false, {
			truncation: { truncated: true, firstLineExceedsLimit: true },
		});
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		const truncatedBash = { command: "cat src/app.mjs" };
		await f.result(
			"bash",
			truncatedBash,
			"trailing output only\n\n[Showing last 200 lines of 900. Full output: /tmp/out.log]",
			false,
			{ truncation: { truncated: true, truncatedBy: "lines" } },
		);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		// Complete untruncated reads/cats containing literal truncation-like fixture text still credit ownership.
		await f.result(
			"read",
			truncatedRead,
			"const note = '[Showing lines 1-3 of 10. Full output: /tmp/example]';\n",
			false,
			{},
		);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);

		addVinciSourceOwnershipCandidates(["src/app.mjs"]);
		await f.result(
			"bash",
			truncatedBash,
			"const note = '[Showing lines 1-3 of 10. Full output: /tmp/example]';\n",
			false,
			{},
		);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);

		// Control: an untruncated successful read credits the candidate.
		addVinciSourceOwnershipCandidates(["src/app.mjs"]);
		await f.result("bash", truncatedBash, "export const x = 1;\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
	});

	it("(2o) keeps failed-read latch across git --no-pager and --no-optional-locks status while flagging quoted mutating git", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		expect(bashLooksMutating("git --no-pager status")).toBe(false);
		expect(bashLooksMutating("git --no-optional-locks status")).toBe(false);
		expect(bashLooksMutating('git -C "repo status fixtures" add tracked.txt')).toBe(true);
		expect(bashLooksMutating("git --no-pager reset --hard")).toBe(true);

		const f = createLoopbreakFixture(repo);
		await f.start("Read files and check git status");

		const failingCat = { command: "cat pkg/src/app.mjs --nonexistent" };
		expect(await f.call("bash", failingCat)).toBeUndefined();
		await f.result("bash", failingCat, "cat: --nonexistent: No such file or directory", true);

		const gitNoPagerStatus = { command: "git --no-pager status" };
		expect(await f.call("bash", gitNoPagerStatus)).toBeUndefined();
		await f.result("bash", gitNoPagerStatus, "nothing to commit", false);

		const gitNoLocksStatus = { command: "git --no-optional-locks status" };
		expect(await f.call("bash", gitNoLocksStatus)).toBeUndefined();
		await f.result("bash", gitNoLocksStatus, "nothing to commit", false);

		// Unchanged repeat of the failed read-only shell command must still be blocked.
		const repeatedFailingCat = await f.call("bash", failingCat);
		expect(repeatedFailingCat?.block).toBe(true);
	});

	it("(2p) bare continue preserves read-only task state across branches until a new edit ask arrives", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const readOnlyPrompt =
			"> Quoted earlier note\n\n  This is a read-only verification request: you must not edit, write, stage, commit, restore, or remove any project file.";
		const branch: Array<{ type: string; message: { role: string; content: Array<{ type: string; text: string }> } }> =
			[
				{ type: "message", message: { role: "user", content: [{ type: "text", text: readOnlyPrompt }] } },
				{ type: "message", message: { role: "user", content: [{ type: "text", text: "continue" }] } },
			];
		const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
		const controls: Array<{ customType: string; content: string }> = [];
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: repo,
			sessionManager: { getSessionId: () => "session-342-ro-continue", getBranch: () => branch },
			ui: { notify() {} },
			abort() {},
		};
		loopbreak({
			on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
				if (!handlers[name]) handlers[name] = [];
				handlers[name].push(fn);
			},
			sendMessage(msg: { customType: string; content: string }) {
				controls.push(msg);
			},
			registerCommand() {},
			registerTool() {},
			appendEntry() {},
		} as never);

		for (const fn of handlers.input ?? []) await fn({ text: readOnlyPrompt, source: "interactive" }, ctx);
		for (const fn of handlers.agent_start ?? []) await fn({}, ctx);
		for (const fn of handlers.input ?? []) await fn({ text: "continue", source: "interactive" }, ctx);
		for (const fn of handlers.agent_start ?? []) await fn({}, ctx);

		for (let i = 0; i < 12; i++) {
			let res: unknown;
			for (const fn of handlers.tool_call ?? [])
				res = await fn({ toolName: "bash", input: { command: `ro-cont-${i}` } }, ctx);
			expect(res).toBeUndefined();
		}
		expect(controls.some((c) => c.customType === "vinci-source-ownership")).toBe(false);

		// Control: once a subsequent non-continue edit prompt arrives, implementation pacing re-arms.
		branch.push({
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "Fix pkg/src/app.mjs now" }] },
		});
		for (const fn of handlers.input ?? []) await fn({ text: "Fix pkg/src/app.mjs now", source: "interactive" }, ctx);
		for (const fn of handlers.agent_start ?? []) await fn({}, ctx);
		for (let i = 0; i < 12; i++) {
			for (const fn of handlers.tool_call ?? [])
				await fn({ toolName: "bash", input: { command: `impl-${i}` } }, ctx);
		}
		expect(controls.some((c) => c.customType === "vinci-source-ownership")).toBe(true);
	});

	it("(1h) keeps tool refusal, limit metadata, and stop reason unified when lookup cap and action cap both fire", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Inspect and update files");

		for (let i = 1; i <= READ_ONLY_NAVIGATION_CEILING; i++) {
			expect(await f.call("read", { path: "pkg/src/app.mjs", offset: i, limit: 1 })).toBeUndefined();
		}
		const lookupCap = (await f.call("read", { path: "pkg/src/app.mjs", offset: 999, limit: 1 })) as
			| { block?: boolean; reason?: string; vinciActionLimitStop?: { limit?: number } }
			| undefined;
		expect(lookupCap?.block).toBe(true);
		expect(lookupCap?.reason).toMatch(/limit of 120 read-only lookups/i);
		expect(lookupCap?.vinciActionLimitStop?.limit).toBeUndefined();
		expect(getVinciAutomationStop().reason).toMatch(/limit of 120 read-only lookups/i);

		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			const editInput = { path: `up-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] };
			expect(await f.call("edit", editInput)).toBeUndefined();
			if (i === 1) await f.result("edit", editInput, `Updated up-${i}.ts`, false);
		}
		const actionCapAfterLookup = (await f.call("bash", { command: "node -e 'process.exit(0)'" })) as
			| { block?: boolean; reason?: string; vinciActionLimitStop?: { limit?: number } }
			| undefined;
		expect(actionCapAfterLookup?.block).toBe(true);
		expect(actionCapAfterLookup?.reason).toMatch(/limit of 25 actions/i);
		expect(actionCapAfterLookup?.vinciActionLimitStop?.limit).toBe(TURN_CALL_CEILING);
		expect(getVinciAutomationStop().reason).toMatch(/limit of 25 actions/i);
	});

	it("(3d) preserves queued continue across invalid-call deferred abort after a cap stop", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
		const signalController = new AbortController();
		let abortedCount = 0;
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: repo,
			signal: signalController.signal,
			sessionManager: { getSessionId: () => "session-342-invalid-abort", getBranch: () => [] },
			ui: { notify() {} },
			abort() {
				abortedCount++;
			},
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

		for (const fn of handlers.input ?? []) await fn({ text: "Update lots of files", source: "interactive" }, ctx);
		for (const fn of handlers.agent_start ?? []) await fn({}, ctx);

		let limitStop: { turnstopSignal?: AbortSignal } | undefined;
		for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
			for (const fn of handlers.tool_call ?? []) {
				const res = (await fn({ toolName: "bash", input: { command: `act-${i}` } }, ctx)) as
					| { vinciActionLimitStop?: { turnstopSignal?: AbortSignal } }
					| undefined;
				if (res?.vinciActionLimitStop) limitStop = res.vinciActionLimitStop;
			}
		}
		expect(limitStop).toBeDefined();

		for (let i = 0; i < 6; i++) {
			for (const fn of handlers.message_end ?? []) {
				await fn(
					{
						message: {
							role: "toolResult",
							toolName: "edit",
							isError: true,
							content: [
								{
									type: "text",
									text: "Validation failed for tool \"edit\": must have required property 'edits'",
								},
							],
						},
					},
					ctx,
				);
			}
		}
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 260));
		expect(abortedCount).toBe(1);
		expect(limitStop?.turnstopSignal).toBe(signalController.signal);
	});

	it("(3d-ii) preserves queued continue when deferred abort was armed BEFORE action cap fired", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
		const signalController = new AbortController();
		let abortedCount = 0;
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: repo,
			signal: signalController.signal,
			sessionManager: { getSessionId: () => "session-342-deferred-before-cap", getBranch: () => [] },
			ui: { notify() {} },
			abort() {
				abortedCount++;
			},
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

		for (const fn of handlers.input ?? []) await fn({ text: "Update lots of files", source: "interactive" }, ctx);
		for (const fn of handlers.agent_start ?? []) await fn({}, ctx);

		// Arm deferred stop BEFORE actionLimitStop exists.
		for (let i = 0; i < 6; i++) {
			for (const fn of handlers.message_end ?? []) {
				await fn(
					{
						message: {
							role: "toolResult",
							toolName: "edit",
							isError: true,
							content: [
								{
									type: "text",
									text: "Validation failed for tool \"edit\": must have required property 'edits'",
								},
							],
						},
					},
					ctx,
				);
			}
		}

		// Now trip the action cap before the 200ms timer fires.
		let limitStop: { turnstopSignal?: AbortSignal } | undefined;
		for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
			for (const fn of handlers.tool_call ?? []) {
				const res = (await fn({ toolName: "bash", input: { command: `act-late-${i}` } }, ctx)) as
					| { vinciActionLimitStop?: { turnstopSignal?: AbortSignal } }
					| undefined;
				if (res?.vinciActionLimitStop) limitStop = res.vinciActionLimitStop;
			}
		}
		expect(limitStop).toBeDefined();

		await new Promise((resolveTimer) => setTimeout(resolveTimer, 260));
		expect(abortedCount).toBe(1);
		expect(limitStop?.turnstopSignal).toBe(signalController.signal);
	});

	it("(3d-iii) skips deferred abort after armed run ends (ctx.signal undefined) and preserves held followUp on extension abort", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
		const signalController = new AbortController();
		let abortedCount = 0;
		const ctx: {
			hasUI: boolean;
			mode: string;
			cwd: string;
			signal: AbortSignal | undefined;
			sessionManager: { getSessionId: () => string; getBranch: () => unknown[] };
			ui: { notify: () => void };
			abort: () => void;
		} = {
			hasUI: true,
			mode: "tui",
			cwd: repo,
			signal: signalController.signal,
			sessionManager: { getSessionId: () => "session-342-deferred-ended", getBranch: () => [] },
			ui: { notify() {} },
			abort() {
				abortedCount++;
			},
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

		for (const fn of handlers.input ?? []) await fn({ text: "Update lots of files", source: "interactive" }, ctx);
		for (const fn of handlers.agent_start ?? []) await fn({}, ctx);

		for (let i = 0; i < 6; i++) {
			for (const fn of handlers.message_end ?? []) {
				await fn(
					{
						message: {
							role: "toolResult",
							toolName: "edit",
							isError: true,
							content: [
								{
									type: "text",
									text: "Validation failed for tool \"edit\": must have required property 'edits'",
								},
							],
						},
					},
					ctx,
				);
			}
		}

		// Original run finishes cleanly (ctx.signal cleared while compaction or follow-up is pending).
		ctx.signal = undefined;
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 260));
		expect(abortedCount).toBe(0);

		// Also verify AgentSession's extension abort() keeps held followUp when this.agent.signal is undefined
		// even after the cap timer already aborted holdSignal and compaction stays enabled.
		let extAbort: (() => void) | undefined;
		const harness = await createHarness({
			tools: [],
			initialActiveToolNames: [],
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, sessionCtx) => {
						extAbort = () => sessionCtx.abort();
					});
				},
			],
			settings: { retry: { enabled: false } },
		});
		harnesses.push(harness);
		await bindInteractive(harness);
		const holdController = new AbortController();
		const holdSignal = holdController.signal;
		const sessionInternal = harness.session as unknown as {
			_vinciPrompt?: { followUp?: { text: string; signal: AbortSignal; stop: { turnstopSignal?: AbortSignal } } };
			_followUpMessages: string[];
		};
		sessionInternal._vinciPrompt = {
			followUp: { text: "continue", signal: holdSignal, stop: { turnstopSignal: holdSignal } },
		};
		holdController.abort();
		sessionInternal._followUpMessages = ["continue"];
		expect(harness.session.agent.signal).toBeUndefined();
		extAbort?.();
		expect(harness.session.getFollowUpMessages()).toEqual(["continue"]);

		// R22 F3: keeping both Run 1 and Run 2 turnstop signals prevents second abort from dropping queued continue.
		const run1Controller = new AbortController();
		const run2Controller = new AbortController();
		const signalsSet = new Set<AbortSignal>([run1Controller.signal, run2Controller.signal]);
		const stopWithBoth = {
			continuePattern: /\bcontinue\b/i,
			turnstopSignal: run2Controller.signal,
			turnstopSignals: signalsSet,
		};
		(sessionInternal as any)._vinciPrompt = {
			followUp: {
				text: "continue",
				signal: run1Controller.signal,
				signals: signalsSet,
				stop: stopWithBoth,
			},
			signals: signalsSet,
		};
		run1Controller.abort();
		run2Controller.abort();
		sessionInternal._followUpMessages = ["continue"];
		Object.defineProperty(harness.session.agent, "signal", {
			configurable: true,
			get: () => run2Controller.signal,
		});
		try {
			extAbort?.();
		} finally {
			delete (harness.session.agent as unknown as Record<string, unknown>).signal;
		}
		expect(harness.session.getFollowUpMessages()).toEqual(["continue"]);
	});

	it("(3e) resets persisted exhausted recoveryAttempts when user sends continue after a cold restart", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const persistedEntries: Array<{ type: string; customType: string; data: unknown }> = [];
		const makeVerification = (branch: Array<{ type: string; customType: string; data: unknown }>) => {
			const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
			const ctx = {
				hasUI: true,
				mode: "tui",
				cwd: process.cwd(),
				sessionManager: { getSessionId: () => "session-342-cold", getBranch: () => branch },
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
				appendEntry(customType: string, data: unknown) {
					persistedEntries.push({ type: "custom", customType, data });
				},
			} as never);
			return { handlers, ctx };
		};

		// Session 1: mutate, fail check, exhaust recovery attempts, and persist state before exit.
		makeVerification([]);
		resetVinciVerificationState();
		recordVinciMutation();
		recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
		recordVinciVerificationRecovery();
		recordVinciVerificationRecovery();
		persistedEntries.push({
			type: "custom",
			customType: "vinci-verification-state",
			data: { ...getVinciVerificationState() },
		});

		// Cold restart (Session 2): session_start clears stop flag, hydrates recoveryAttempts === 2, then user says continue.
		const s2 = makeVerification(persistedEntries);
		resetVinciVerificationState();
		for (const fn of s2.handlers.session_start ?? []) await fn({}, s2.ctx);
		expect(getVinciAutomationStop().stopped).toBe(false);
		const restored = getVinciVerificationState();
		expect(restored.variant === "normal" ? restored.recoveryAttempts : -1).toBe(2);

		for (const fn of s2.handlers.input ?? []) await fn({ text: "continue", source: "interactive" }, s2.ctx);
		const afterContinue = getVinciVerificationState();
		expect(afterContinue.variant === "normal" ? afterContinue.recoveryAttempts : -1).toBe(0);
	});

	it("(r10-F1) unquoted heredoc line continuation keeps EOF open while quoted delimiter closes on EOF", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export const x = 1;\n", "utf8");
		execFileSync("git", ["add", "src/app.mjs"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add src/app.mjs"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Fix bug safely");
		addVinciSourceOwnershipCandidates(["src/app.mjs"]);

		const continuedUnquoted = { command: ": <<EOF\nprefix\\\nEOF\ncat src/app.mjs\nEOF" };
		expect(await f.call("bash", continuedUnquoted)).toBeUndefined();
		await f.result("bash", continuedUnquoted, "", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		// Quoted heredoc does NOT perform backslash-newline joining: first EOF closes the heredoc,
		// so the following cat runs for real and credits ownership.
		const continuedQuoted = { command: ": <<'EOF'\nprefix\\\nEOF\ncat src/app.mjs" };
		expect(await f.call("bash", continuedQuoted)).toBeUndefined();
		await f.result("bash", continuedQuoted, "export const x = 1;\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);

		// Unquoted split delimiter `EO\` + `\n` + `F` also closes the heredoc as in Bash.
		addVinciSourceOwnershipCandidates(["src/app.mjs"]);
		const splitDelimiter = { command: ": <<EOF\nEO\\\nF\ncat src/app.mjs" };
		expect(await f.call("bash", splitDelimiter)).toBeUndefined();
		await f.result("bash", splitDelimiter, "export const x = 1;\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
	});

	it("(r10-F2) sed ownership read requires at least one non-empty stdout line", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export const x = 1;\n", "utf8");
		execFileSync("git", ["add", "src/app.mjs"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add src/app.mjs"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Fix bug safely");
		addVinciSourceOwnershipCandidates(["src/app.mjs"]);

		const emptyRangeSed = { command: "sed -n '999999p' src/app.mjs" };
		expect(await f.call("bash", emptyRangeSed)).toBeUndefined();
		await f.result("bash", emptyRangeSed, "(no output)", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		await f.result("bash", emptyRangeSed, "   \n  ", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		const pipedEchoSed = { command: "echo header && sed -n '999999p' src/app.mjs" };
		expect(await f.call("bash", pipedEchoSed)).toBeUndefined();
		await f.result("bash", pipedEchoSed, "header\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		const multiSed = { command: "sed -n '1p' src/other.mjs && sed -n '999999p' src/app.mjs" };
		expect(await f.call("bash", multiSed)).toBeUndefined();
		await f.result("bash", multiSed, "export const other = 1;\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		const cdDashSed = { command: "cd pkg && cd - && sed -n '999999p' src/app.mjs" };
		expect(await f.call("bash", cdDashSed)).toBeUndefined();
		await f.result("bash", cdDashSed, "/repo\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		const multiOperandSed = { command: "sed -n '1p' src/other.mjs src/app.mjs" };
		expect(await f.call("bash", multiOperandSed)).toBeUndefined();
		await f.result("bash", multiOperandSed, "export const other = 1;\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		const validDollarSed = { command: "cd pkg && sed -n '$p' src/app.mjs" };
		addVinciSourceOwnershipCandidates(["pkg/src/app.mjs"]);
		expect(await f.call("bash", validDollarSed)).toBeUndefined();
		await f.result("bash", validDollarSed, "export const last = 1;\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

		const validRangeSed = { command: "sed -n '1,5p' src/app.mjs" };
		expect(await f.call("bash", validRangeSed)).toBeUndefined();
		await f.result("bash", validRangeSed, "export const x = 1;\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
	});

	it("(r10-F3) splits newline and standalone & in bashLooksMutating while keeping fd redirects", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);

		expect(bashLooksMutating("git --no-pager status\ntouch notes.txt")).toBe(true);
		expect(bashLooksMutating("git --no-pager status & touch notes.txt")).toBe(true);
		expect(bashLooksMutating("git --no-pager status >&2")).toBe(false);
		expect(bashLooksMutating("git --no-pager status\ncat pkg/src/app.mjs")).toBe(false);

		const f = createLoopbreakFixture(repo);
		await f.start("Inspect and update files");
		const failingCat = { command: "cat pkg/src/app.mjs --nonexistent" };
		expect(await f.call("bash", failingCat)).toBeUndefined();
		await f.result("bash", failingCat, "cat: --nonexistent: No such file or directory", true);

		const mixedNewlineMutation = { command: "git --no-pager status\ntouch notes.txt" };
		expect(await f.call("bash", mixedNewlineMutation)).toBeUndefined();
		await f.result("bash", mixedNewlineMutation, "", false);

		// Clearing failedReadOnlyShellCalls after the bash mutation lets the read retry run again.
		expect(await f.call("bash", failingCat)).toBeUndefined();
	});

	it("(r10-F4) successful read-only shell output containing 'no changes' does not latch failed-read guard", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		writeFileSync(join(repo, "pkg", "src", "app.mjs"), "// no changes needed\nexport const x = 1;\n", "utf8");
		execFileSync("git", ["add", "pkg/src/app.mjs"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "update app"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo);
		await f.start("Check repo status and inspect source");

		const statusCmd = { command: "git status" };
		expect(await f.call("bash", statusCmd)).toBeUndefined();
		await f.result("bash", statusCmd, "On branch main\nno changes added to commit", false);
		expect(await f.call("bash", statusCmd)).toBeUndefined();

		const catCmd = { command: "cat pkg/src/app.mjs" };
		expect(await f.call("bash", catCmd)).toBeUndefined();
		await f.result("bash", catCmd, "// no changes needed\nexport const x = 1;\n", false);
		expect(await f.call("bash", catCmd)).toBeUndefined();

		// Negative control: an actual failing read-only shell command (isError: true) still latches immediately.
		const failingCat = { command: "cat pkg/src/app.mjs --missing" };
		expect(await f.call("bash", failingCat)).toBeUndefined();
		await f.result("bash", failingCat, "cat: --missing: No such file or directory", true);
		expect((await f.call("bash", failingCat))?.block).toBe(true);
	});

	it("(r10-F5) queued streaming followUp keeps automation stop frozen until message_start delivery", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		let observedStoppedWhenQueued: boolean | undefined;
		let blockedWhileQueued: boolean | undefined;
		let observedStoppedOnFollowUpTurn: boolean | undefined;

		const harness = await createHarness({
			tools: [
				{
					name: "probe",
					label: "probe",
					description: "Probe stop state while streaming",
					parameters: { type: "object", properties: {} } as never,
					async execute() {
						return { content: [{ type: "text", text: "probed" }], details: {} };
					},
				},
				{
					name: "edit",
					label: "edit",
					description: "Edit a file",
					parameters: { type: "object", properties: { path: { type: "string" } } } as never,
					async execute() {
						return { content: [{ type: "text", text: "edited" }], details: {} };
					},
				},
			],
			initialActiveToolNames: ["probe", "edit"],
			extensionFactories: [verification, todo],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "p-1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("edit", { path: "src/app.mjs" }, { id: "e-queued" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Stopped before follow-up."),
			fauxAssistantMessage([fauxToolCall("edit", { path: "src/app.mjs" }, { id: "e-delivered" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Completed after follow-up delivery."),
		]);

		let queued = false;
		const unsub = harness.session.agent.subscribe(async (event) => {
			if (event.type === "tool_execution_end" && event.toolCallId === "p-1" && !queued) {
				queued = true;
				requestVinciAutomationStop("pre-cap firm stop");
				await harness.session.prompt("continue", { source: "interactive", streamingBehavior: "followUp" });
				observedStoppedWhenQueued = getVinciAutomationStop().stopped;
			}
			if (event.type === "tool_execution_end" && event.toolCallId === "e-queued") {
				blockedWhileQueued = event.isError;
			}
			if (event.type === "message_start" && event.message.role === "user") {
				const text = (event.message.content as Array<{ type: string; text?: string }>)
					.map((p) => p.text ?? "")
					.join("");
				if (text === "continue") {
					observedStoppedOnFollowUpTurn = getVinciAutomationStop().stopped;
				}
			}
		});

		try {
			await harness.session.prompt("Start initial task");
		} finally {
			unsub();
		}

		expect(observedStoppedWhenQueued).toBe(true);
		expect(blockedWhileQueued).toBe(true);
		expect(observedStoppedOnFollowUpTurn).toBe(false);
	});

	it("(r10-F6) RPC followUp delivers through message_start to clear stop and reset exhausted verifier", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		let observedStoppedWhileQueued: boolean | undefined;
		let attemptsAfterFollowUpDelivery: number | undefined;
		let statusAfterFollowUpDelivery: string | undefined;

		const harness = await createHarness({
			tools: [
				{
					name: "probe",
					label: "probe",
					description: "Probe during run",
					parameters: { type: "object", properties: {} } as never,
					async execute() {
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				},
			],
			initialActiveToolNames: ["probe"],
			extensionFactories: [verification],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "rpc-p1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Waiting on RPC follow-up."),
			fauxAssistantMessage("Continued after RPC follow-up."),
		]);

		let queuedRpcFollowUp = false;
		let queuedExtensionFollowUp = false;
		const unsub = harness.session.agent.subscribe(async (event) => {
			if (event.type === "tool_execution_end" && event.toolCallId === "rpc-p1" && !queuedRpcFollowUp) {
				queuedRpcFollowUp = true;
				recordVinciMutation();
				recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
				recordVinciVerificationRecovery();
				recordVinciVerificationRecovery();
				requestVinciAutomationStop("verification exhausted");
				await harness.session.followUp("continue", undefined, "rpc");
				observedStoppedWhileQueued = getVinciAutomationStop().stopped;
			}
			if (event.type === "message_start" && event.message.role === "user") {
				const text = (event.message.content as Array<{ type: string; text?: string }>)
					.map((p) => p.text ?? "")
					.join("");
				if (text === "continue") {
					const vs = getVinciVerificationState();
					attemptsAfterFollowUpDelivery = vs.variant === "normal" ? vs.recoveryAttempts : -1;
					statusAfterFollowUpDelivery = vs.status;
				}
			}
		});

		try {
			await harness.session.prompt("Initial work");
		} finally {
			unsub();
		}

		expect(observedStoppedWhileQueued).toBe(true);
		expect(getVinciAutomationStop().stopped).toBe(false);
		expect(attemptsAfterFollowUpDelivery).toBe(0);
		expect(statusAfterFollowUpDelivery).toBe("failed");

		// Negative control: extension-originated follow-up via sendUserMessage must NOT clear stop or reset exhausted recovery.
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "ext-p1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Waiting on extension follow-up."),
			fauxAssistantMessage("After extension follow-up."),
		]);
		let attemptsAfterExtensionDelivery: number | undefined;
		let stoppedAfterExtensionDelivery: boolean | undefined;
		const unsubExt = harness.session.agent.subscribe(async (event) => {
			if (event.type === "tool_execution_end" && event.toolCallId === "ext-p1" && !queuedExtensionFollowUp) {
				queuedExtensionFollowUp = true;
				recordVinciMutation();
				recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
				recordVinciVerificationRecovery();
				recordVinciVerificationRecovery();
				requestVinciAutomationStop("verification exhausted");
				await harness.session.sendUserMessage("continue", { deliverAs: "followUp" });
			}
			if (event.type === "message_start" && event.message.role === "user") {
				const text = (event.message.content as Array<{ type: string; text?: string }>)
					.map((p) => p.text ?? "")
					.join("");
				if (text === "continue") {
					const vs = getVinciVerificationState();
					attemptsAfterExtensionDelivery = vs.variant === "normal" ? vs.recoveryAttempts : -1;
					stoppedAfterExtensionDelivery = getVinciAutomationStop().stopped;
				}
			}
		});
		try {
			await harness.session.prompt("Second task");
		} finally {
			unsubExt();
		}
		expect(stoppedAfterExtensionDelivery).toBe(true);
		expect(attemptsAfterExtensionDelivery).toBe(2);
	});

	it("(r11-F2) dequeued user continue record cannot let later extension follow-up release automation stop", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		const harness = await createHarness({
			tools: [
				{
					name: "probe",
					label: "probe",
					description: "Probe during run",
					parameters: { type: "object", properties: {} } as never,
					async execute() {
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				},
			],
			initialActiveToolNames: ["probe"],
			extensionFactories: [verification],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "cancel-p1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Waiting after canceled user continue."),
			fauxAssistantMessage("Idle after extension sendUserMessage."),
		]);

		let triggered = false;
		let attemptsAtMessageStart: number | undefined;
		let stoppedAtMessageStart: boolean | undefined;
		let waitingSecondTurn = false;
		const unsub = harness.session.agent.subscribe(async (event) => {
			if (event.type === "tool_execution_end" && event.toolCallId === "cancel-p1" && !triggered) {
				triggered = true;
				// Queue user "continue" through prompt() so input hooks record queuedUserInputs, then cancel it.
				await harness.session.prompt("continue", { streamingBehavior: "followUp", source: "interactive" });
				harness.session.clearQueue();
			}
			if (waitingSecondTurn && event.type === "message_start" && event.message.role === "user") {
				const text = (event.message.content as Array<{ type: string; text?: string }>)
					.map((p) => p.text ?? "")
					.join("");
				if (text === "continue") {
					const vs = getVinciVerificationState();
					attemptsAtMessageStart = vs.variant === "normal" ? vs.recoveryAttempts : -1;
					stoppedAtMessageStart = getVinciAutomationStop().stopped;
				}
			}
		});
		try {
			await harness.session.prompt("Run turn 1 with canceled streaming continue");
			recordVinciMutation();
			recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
			recordVinciVerificationRecovery();
			recordVinciVerificationRecovery();
			requestVinciAutomationStop("verification exhausted");
			waitingSecondTurn = true;
			await harness.session.sendUserMessage("continue");
		} finally {
			unsub();
		}

		expect(stoppedAtMessageStart).toBe(true);
		expect(attemptsAtMessageStart).toBe(2);
		expect(getVinciAutomationStop().stopped).toBe(true);
	});

	it("(r12-F1) abandoned queued user continue cannot leak user provenance onto queued or direct extension sendUserMessage", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		// Subcase A: abandoned user follow-up ahead of an extension follow-up with identical text
		// must not hijack source attribution via FIFO / string fallback (_followUpObjects identity).
		const queuedHarness = await createHarness({
			tools: [
				{
					name: "probe",
					label: "probe",
					description: "Probe during run",
					parameters: { type: "object", properties: {} } as never,
					async execute() {
						await queuedHarness.session.followUp("continue", undefined, "interactive");
						queuedHarness.session.agent.clearFollowUpQueue();
						recordVinciMutation();
						recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
						recordVinciVerificationRecovery();
						recordVinciVerificationRecovery();
						requestVinciAutomationStop("verification exhausted");
						await queuedHarness.session.sendUserMessage("continue", { deliverAs: "followUp" });
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				},
			],
			initialActiveToolNames: ["probe"],
			extensionFactories: [verification],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		harnesses.push(queuedHarness);
		await bindInteractive(queuedHarness);

		queuedHarness.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "queued-p1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Turn 1 after probe."),
			fauxAssistantMessage("Extension followUp continue response."),
		]);

		let attemptsAtQueuedExtStart: number | undefined;
		let stoppedAtQueuedExtStart: boolean | undefined;
		const unsubQueued = queuedHarness.session.agent.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "user") {
				const text = (event.message.content as Array<{ type: string; text?: string }>)
					.map((p) => p.text ?? "")
					.join("");
				if (text === "continue") {
					const vs = getVinciVerificationState();
					attemptsAtQueuedExtStart = vs.variant === "normal" ? vs.recoveryAttempts : -1;
					stoppedAtQueuedExtStart = getVinciAutomationStop().stopped;
				}
			}
		});
		try {
			await queuedHarness.session.prompt("Run turn 1 with stale interactive follow-up before extension followUp");
			await queuedHarness.session.agent.waitForIdle();
		} finally {
			unsubQueued();
		}
		expect(attemptsAtQueuedExtStart).toBe(2);
		expect(stoppedAtQueuedExtStart).toBe(true);
		expect(queuedHarness.session.getFollowUpMessages()).toEqual(["continue"]);

		// Subcase B: abandoned user follow-up on a finished run must not be consumed or leak source
		// onto a subsequent direct idle extension sendUserMessage("continue") (_directPromptSources).
		const directHarness = await createHarness({
			tools: [
				{
					name: "probe",
					label: "probe",
					description: "Probe during run",
					parameters: { type: "object", properties: {} } as never,
					async execute() {
						await directHarness.session.followUp("continue", undefined, "rpc");
						directHarness.session.agent.clearFollowUpQueue();
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				},
			],
			initialActiveToolNames: ["probe"],
			extensionFactories: [verification],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		harnesses.push(directHarness);
		await bindInteractive(directHarness);

		directHarness.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "direct-p1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Finished turn with orphaned session follow-up."),
		]);

		let attemptsAtExtensionStart: number | undefined;
		let stoppedAtExtensionStart: boolean | undefined;
		let watchingExtensionTurn = false;
		let capturedFirst = false;
		const unsubDirect = directHarness.session.agent.subscribe((event) => {
			if (
				watchingExtensionTurn &&
				!capturedFirst &&
				event.type === "message_start" &&
				event.message.role === "user"
			) {
				const text = (event.message.content as Array<{ type: string; text?: string }>)
					.map((p) => p.text ?? "")
					.join("");
				if (text === "continue") {
					capturedFirst = true;
					const vs = getVinciVerificationState();
					attemptsAtExtensionStart = vs.variant === "normal" ? vs.recoveryAttempts : -1;
					stoppedAtExtensionStart = getVinciAutomationStop().stopped;
				}
			}
		});
		try {
			await directHarness.session.prompt("Run turn 1 with orphaned rpc follow-up");
			await directHarness.session.agent.waitForIdle();
			expect(directHarness.session.getFollowUpMessages()).toEqual(["continue"]);

			directHarness.setResponses([fauxAssistantMessage("Idle after direct extension sendUserMessage.")]);
			recordVinciMutation();
			recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
			recordVinciVerificationRecovery();
			recordVinciVerificationRecovery();
			requestVinciAutomationStop("verification exhausted");
			watchingExtensionTurn = true;
			await directHarness.session.sendUserMessage("continue");
		} finally {
			unsubDirect();
		}

		expect(capturedFirst).toBe(true);
		expect(stoppedAtExtensionStart).toBe(true);
		expect(attemptsAtExtensionStart).toBe(2);
		expect(directHarness.session.getFollowUpMessages()).toEqual(["continue"]);
	});

	it("(r12-F2) stderr-only bash execution exiting 0 and trailing failing cd do not satisfy source ownership", async () => {
		resetVinciSourceOwnership();
		const repo = createDisposableGitRepo();
		const binDir = mkdtempSync(join(tmpdir(), "vinci-r12-f2-bin-"));
		const origPath = process.env.PATH ?? "";
		const makeEditInput = (tag: string) => ({
			path: "pkg/src/app.mjs",
			edits: [{ oldText: "return a - b;", newText: `return a + b; // ${tag}` }],
		});
		try {
			const sedShim = join(binDir, "sed");
			writeFileSync(sedShim, "#!/bin/sh\necho 'sed: diagnostic notice on stderr' >&2\nexit 0\n", "utf8");
			chmodSync(sedShim, 0o755);

			const f = createLoopbreakFixture(repo, { extraExtensions: [scope] });
			await f.start("Inspect and fix pkg/src/app.mjs");
			addVinciSourceOwnershipCandidates(["pkg/src/app.mjs"], repo);
			const block1 = await f.call("edit", makeEditInput("probe-1"));
			expect(block1?.block).toBe(true);
			expect(block1?.reason ?? "").not.toContain("paused a repeated action");

			const bashTool = createBashTool(repo);

			// Real bash execution targeting pkg/src/app.mjs with valid read-only sed flags, zero stdout,
			// non-empty stderr, and exit 0 (only `hasStdout === false` denies credit).
			vi.stubEnv("PATH", `${binDir}:${origPath}`);
			const stderrCmd = { command: "sed -n -e '1,10p' pkg/src/app.mjs" };
			expect(await f.call("bash", stderrCmd)).toBeUndefined();
			const stderrResult = await bashTool.execute("bash-stderr-only", stderrCmd);
			vi.stubEnv("PATH", origPath);
			const stderrText = stderrResult.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(stderrText).toContain("diagnostic notice");
			expect(stderrResult.details?.hasStdout).toBe(false);
			await f.result("bash", stderrCmd, stderrText, false, stderrResult.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs"]);
			const block2 = await f.call("edit", makeEditInput("probe-2"));
			expect(block2?.block).toBe(true);
			expect(block2?.reason ?? "").not.toContain("paused a repeated action");

			// Real bash execution with a trailing failing `cd` masked by `; true`: multi-statement `cd`
			// is no longer assumed silent or part of single-output sed.
			const cdMaskCmd = { command: "cd pkg && sed -n '1,10p' src/app.mjs; cd missing-dir; true" };
			expect(await f.call("bash", cdMaskCmd)).toBeUndefined();
			const cdMaskResult = await bashTool.execute("bash-cd-masked", cdMaskCmd);
			const cdMaskText = cdMaskResult.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(cdMaskResult.details?.hasStdout).toBe(true);
			await f.result("bash", cdMaskCmd, cdMaskText, false, cdMaskResult.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs"]);
			const block3 = await f.call("edit", makeEditInput("probe-3"));
			expect(block3?.block).toBe(true);
			expect(block3?.reason ?? "").not.toContain("paused a repeated action");

			// Positive control: a single-statement succeeding `cd && sed` satisfies ownership and unblocks edit.
			const sedSuccessCmd = { command: "cd pkg && sed -n -e '1,10p' src/app.mjs" };
			expect(await f.call("bash", sedSuccessCmd)).toBeUndefined();
			const successResult = await bashTool.execute("bash-cd-sed-ok", sedSuccessCmd);
			const successText = successResult.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(successResult.details?.hasStdout).toBe(true);
			await f.result("bash", sedSuccessCmd, successText, false, successResult.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
			expect(await f.call("edit", makeEditInput("probe-final"))).toBeUndefined();
		} finally {
			vi.stubEnv("PATH", origPath);
			resetVinciSourceOwnership();
			rmSync(binDir, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("(r12-F3) output-length auto-continuation preserves loopbreak action budget across autoContinuation while user prompt resets it", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		const executedProbes: string[] = [];
		const observedAgentStarts: Array<{ autoContinuation?: boolean }> = [];
		const seenStarts: Array<boolean | undefined> = [];

		const editTool: AgentTool = {
			name: "edit",
			label: "edit",
			description: "Edit action",
			parameters: { type: "object", properties: { step: { type: "string" } } } as never,
			async execute(_id, params) {
				executedProbes.push(String((params as { step?: unknown }).step ?? ""));
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};

		const harness = await createHarness({
			tools: [editTool],
			initialActiveToolNames: ["edit"],
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", async (event) => {
						seenStarts.push(event.autoContinuation);
						observedAgentStarts.push({ autoContinuation: event.autoContinuation });
					});
				},
				loopbreak,
			],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		harness.setResponses([
			...Array.from({ length: TURN_CALL_CEILING - 1 }, (_, i) =>
				fauxAssistantMessage([fauxToolCall("edit", { step: `t1-${i}` }, { id: `p1-${i}` })], {
					stopReason: "toolUse",
				}),
			),
			fauxAssistantMessage("Partial answer truncated by limit", { stopReason: "length" }),
			// Continuation turn: action #25 succeeds, action #26 exceeds TURN_CALL_CEILING (residue preserved!)
			fauxAssistantMessage([fauxToolCall("edit", { step: "cont-25" }, { id: "p-cont-25" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("edit", { step: "cont-26-over" }, { id: "p-cont-26" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Continuation stopped after cap."),
			// Fresh explicit user prompt resets budget cleanly.
			fauxAssistantMessage([fauxToolCall("edit", { step: "fresh-user-1" }, { id: "p-fresh-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Fresh user turn complete."),
		]);

		await harness.session.prompt("Explain all probe steps without changing code");
		expect(executedProbes).toHaveLength(TURN_CALL_CEILING);
		expect(executedProbes).toContain("cont-25");
		expect(executedProbes).not.toContain("cont-26-over");
		expect(getVinciAutomationStop().stopped).toBe(true);
		expect(getVinciAutomationStop().reason).toMatch(/limit of 25 actions/i);
		expect(seenStarts).toEqual([undefined, true]);

		await harness.session.prompt("Start fresh user turn");
		expect(executedProbes).toContain("fresh-user-1");
		expect(observedAgentStarts.map((e) => e.autoContinuation)).toEqual([undefined, true, undefined]);
	});

	it("(r12-F4) trailing '; true' after a non-last read-only sed does not satisfy pending source ownership (isLastStatement mutation control)", async () => {
		const repo = createDisposableGitRepo();
		const binDir = mkdtempSync(join(tmpdir(), "vinci-r12-f4-bin-"));
		const origPath = process.env.PATH ?? "";
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo, { extraExtensions: [scope] });
		const makeEditInput = (oldText: string) => ({
			path: "pkg/src/app.mjs",
			edits: [{ oldText, newText: "return a + b;" }],
		});

		try {
			const sedShim = join(binDir, "sed");
			writeFileSync(sedShim, "#!/bin/sh\necho 'partial output before failing exit'\nexit 1\n", "utf8");
			chmodSync(sedShim, 0o755);

			await f.start("Fix pkg/src/app.mjs add()");
			addVinciSourceOwnershipCandidates(["pkg/src/app.mjs"], repo);
			const block1 = await f.call("edit", makeEditInput("probe-1"));
			expect(block1?.block).toBe(true);

			const bashTool = createBashTool(repo);
			// Valid read-only sed script + single silent `; true` passes commandHasSingleOutputSed;
			// ONLY `!isLastStatement` blocks false ownership credit when sed exits non-zero.
			vi.stubEnv("PATH", `${binDir}:${origPath}`);
			const maskedFailedSed = { command: "sed -n -e '1,10p' pkg/src/app.mjs; true" };
			expect(await f.call("bash", maskedFailedSed)).toBeUndefined();
			const maskedResult = await bashTool.execute("bash-masked-sed", maskedFailedSed);
			vi.stubEnv("PATH", origPath);
			const maskedText = maskedResult.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(maskedResult.details?.hasStdout).toBe(true);
			await f.result("bash", maskedFailedSed, maskedText, false, maskedResult.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["pkg/src/app.mjs"]);
			const block2 = await f.call("edit", makeEditInput("probe-2"));
			expect(block2?.block).toBe(true);
			expect(block2?.reason ?? "").not.toContain("paused a repeated action");

			const validSed = { command: "sed -n '1,10p' pkg/src/app.mjs" };
			expect(await f.call("bash", validSed)).toBeUndefined();
			const validResult = await bashTool.execute("bash-valid-sed", validSed);
			const validText = validResult.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(validResult.details?.hasStdout).toBe(true);
			await f.result("bash", validSed, validText, false, validResult.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
			expect(await f.call("edit", makeEditInput("probe-final"))).toBeUndefined();
		} finally {
			vi.stubEnv("PATH", origPath);
			resetVinciSourceOwnership();
			rmSync(binDir, { recursive: true, force: true });
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("(r12-F5) unmatched core Agent user-role message cannot inherit extension provenance or release automation stop", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		const startedMessages: Array<{ text: string; inputSource?: string }> = [];
		const harness = await createHarness({
			tools: [
				{
					name: "probe",
					label: "probe",
					description: "Inject unmatched core agent follow-up",
					parameters: { type: "object", properties: {} } as never,
					async execute() {
						// Queue and cancel a same-text user followUp directly on agent so queuedUserInputs retains it.
						await harness.session.prompt("continue", { streamingBehavior: "followUp", source: "interactive" });
						harness.session.agent.clearFollowUpQueue();
						recordVinciMutation();
						recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
						recordVinciVerificationRecovery();
						recordVinciVerificationRecovery();
						requestVinciAutomationStop("verification exhausted");
						await harness.session.agent.followUp({
							role: "user",
							content: [{ type: "text", text: "continue" }],
							timestamp: Date.now(),
						});
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				},
			],
			initialActiveToolNames: ["probe"],
			extensionFactories: [
				(pi) => {
					pi.on("message_start", async (event) => {
						if (event.message.role !== "user") return;
						const text = (event.message.content as Array<{ type: string; text?: string }>)
							.map((p) => p.text ?? "")
							.join("");
						startedMessages.push({
							text,
							inputSource: (event as { inputSource?: string }).inputSource,
						});
					});
				},
				verification,
			],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "unmatched-p1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Direct extension turn complete."),
			fauxAssistantMessage("Response to unmatched user-role message."),
		]);

		await harness.session.sendUserMessage("ext-trigger");

		expect(startedMessages).toEqual([
			{ text: "ext-trigger", inputSource: "extension" },
			{ text: "continue", inputSource: undefined },
		]);
		expect(getVinciAutomationStop().stopped).toBe(true);
		const vs = getVinciVerificationState();
		expect(vs.variant === "normal" ? vs.recoveryAttempts : -1).toBe(2);
	});

	it("(r13-F1) automatic retries and overflow compaction inside auto-continuation preserve action budget while queued user prompts reset", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		const executedProbes: string[] = [];
		const observedStarts: Array<{ autoContinuation?: boolean; continuesRetry?: boolean }> = [];
		const editTool: AgentTool = {
			name: "edit",
			label: "edit",
			description: "Edit action",
			parameters: { type: "object", properties: { step: { type: "string" } } } as never,
			async execute(_id, params) {
				executedProbes.push(String((params as { step?: unknown }).step ?? ""));
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};

		const harness = await createHarness({
			tools: [editTool],
			initialActiveToolNames: ["edit"],
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", async (event) => {
						observedStarts.push({
							autoContinuation: event.autoContinuation,
							continuesRetry: event.continuesRetry,
						});
					});
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "compacted-summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
				loopbreak,
			],
			settings: {
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
				compaction: { enabled: true, keepRecentTokens: 1 },
			},
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		harness.setResponses([
			...Array.from({ length: TURN_CALL_CEILING - 2 }, (_, i) =>
				fauxAssistantMessage([fauxToolCall("edit", { step: `base-${i}` }, { id: `b-${i}` })], {
					stopReason: "toolUse",
				}),
			),
			// Ends with length cut so _runVinciAutoContinuation runs.
			fauxAssistantMessage("Partial answer truncated by limit", { stopReason: "length" }),
			// Inside _runVinciAutoContinuation: retryable provider error before edit #24.
			fauxAssistantMessage("Temporary upstream failure", { stopReason: "error", errorMessage: "429 rate limit" }),
			// Auto-retry resumes -> action #24 succeeds, then context overflow triggers compaction + continue().
			fauxAssistantMessage([fauxToolCall("edit", { step: "retry-24" }, { id: "r-24" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Context overflow error", {
				stopReason: "error",
				errorMessage: "prompt is too long: exceeded context window",
			}),
			// Overflow compaction retry resumes -> action #25 succeeds, action #26 is blocked by 25-action cap!
			fauxAssistantMessage([fauxToolCall("edit", { step: "overflow-25" }, { id: "o-25" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("edit", { step: "overflow-26-over" }, { id: "o-26" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Stopped after cap across retry and overflow."),
			// Fresh queued user prompt after idle gets clean budget and no autoContinuation.
			fauxAssistantMessage([fauxToolCall("edit", { step: "fresh-user" }, { id: "f-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done fresh user prompt."),
		]);

		await harness.session.prompt("Run work with auto-continuation retry and overflow");
		expect(executedProbes).toHaveLength(TURN_CALL_CEILING);
		expect(executedProbes).toContain("retry-24");
		expect(executedProbes).toContain("overflow-25");
		expect(executedProbes).not.toContain("overflow-26-over");
		expect(getVinciAutomationStop().stopped).toBe(true);

		await harness.session.prompt("Fresh explicit user turn");
		expect(executedProbes).toContain("fresh-user");
		expect(observedStarts).toEqual([
			{ autoContinuation: undefined, continuesRetry: false },
			{ autoContinuation: true, continuesRetry: false },
			{ autoContinuation: true, continuesRetry: true },
			{ autoContinuation: true, continuesRetry: false },
			{ autoContinuation: undefined, continuesRetry: false },
		]);
	});

	it("(r13-F3) failed earlier cd does not misattribute subsequent relative cat against pending ownership path", async () => {
		resetVinciSourceOwnership();
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		// Create ./src/app.mjs in cwd while pending ownership targets missing-dir/src/app.mjs.
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export const decoy = true;\n", "utf8");
		try {
			const f = createLoopbreakFixture(repo, { extraExtensions: [scope] });
			await f.start("Fix missing-dir/src/app.mjs");
			addVinciSourceOwnershipCandidates(["missing-dir/src/app.mjs"], repo);

			const bashTool = createBashTool(repo);
			const cmd = { command: "cd missing-dir; cat src/app.mjs" };
			expect(await f.call("bash", cmd)).toBeUndefined();
			const res = await bashTool.execute("bash-failed-cd-cat", cmd);
			const outText = res.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			expect(res.details?.hasStdout).toBe(true);
			expect(outText).toContain("decoy");
			await f.result("bash", cmd, outText, false, res.details);

			// Failed cd must never resolve relative cat src/app.mjs to missing-dir/src/app.mjs.
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["missing-dir/src/app.mjs"]);
		} finally {
			resetVinciSourceOwnership();
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("(r14-F1) ordinary provider retry in main prompt loop preserves action cap across retry", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		const executed: string[] = [];
		const observedStarts: Array<{ autoContinuation?: boolean; continuesRetry?: boolean }> = [];
		const editTool: AgentTool = {
			name: "edit",
			label: "edit",
			description: "Edit action",
			parameters: { type: "object", properties: { step: { type: "string" } } } as never,
			async execute(_id, params) {
				executed.push(String((params as { step?: unknown }).step ?? ""));
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};

		const harness = await createHarness({
			tools: [editTool],
			initialActiveToolNames: ["edit"],
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", async (event) => {
						observedStarts.push({
							autoContinuation: event.autoContinuation,
							continuesRetry: event.continuesRetry,
						});
					});
				},
				loopbreak,
			],
			settings: {
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		harness.setResponses([
			...Array.from({ length: TURN_CALL_CEILING }, (_, i) =>
				fauxAssistantMessage([fauxToolCall("edit", { step: `base-${i + 1}` }, { id: `b-${i + 1}` })], {
					stopReason: "toolUse",
				}),
			),
			fauxAssistantMessage("503 Service Unavailable", {
				stopReason: "error",
				errorMessage: "503 Service Unavailable",
			}),
			fauxAssistantMessage([fauxToolCall("edit", { step: "after-retry-over-cap" }, { id: "r-over" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Stopped on retry."),
		]);

		await harness.session.prompt("Run work through provider retry");
		expect(executed).toHaveLength(TURN_CALL_CEILING);
		expect(executed).not.toContain("after-retry-over-cap");
		expect(observedStarts).toEqual([
			{ autoContinuation: undefined, continuesRetry: false },
			{ autoContinuation: undefined, continuesRetry: true },
		]);
	});

	it("(r14-F2) waiting user followUp does not refresh action budget for a queued extension steer", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		const executed: string[] = [];
		const observedStarts: Array<{ autoContinuation?: boolean; toolCount: number }> = [];
		let queuedDuringFirstTurn = false;
		const editTool: AgentTool = {
			name: "edit",
			label: "edit",
			description: "Edit action",
			parameters: { type: "object", properties: { step: { type: "string" } } } as never,
			async execute(_id, params) {
				const step = String((params as { step?: unknown }).step ?? "");
				executed.push(step);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};

		const harness = await createHarness({
			tools: [editTool],
			initialActiveToolNames: ["edit"],
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", async (event) => {
						observedStarts.push({ autoContinuation: event.autoContinuation, toolCount: executed.length });
					});
					pi.on("agent_end", async () => {
						if (!queuedDuringFirstTurn) {
							queuedDuringFirstTurn = true;
							// Queue a user follow-up FIRST, then an extension steering message at agent_end:
							// agent.continue() drains steeringQueue before followUpQueue.
							await harness.session.followUp("user followUp prompt");
							await harness.session.steer("extension verification nudge", undefined, "extension");
						}
					});
				},
				loopbreak,
			],
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		harness.setResponses([
			...Array.from({ length: TURN_CALL_CEILING }, (_, i) =>
				fauxAssistantMessage([fauxToolCall("edit", { step: `base-${i + 1}` }, { id: `b-${i + 1}` })], {
					stopReason: "toolUse",
				}),
			),
			fauxAssistantMessage("Base done."),
			// Extension steer drains first while user followUp is still waiting -> cap stays active!
			fauxAssistantMessage([fauxToolCall("edit", { step: "ext-steer-blocked" }, { id: "e-block" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Ext steer finished."),
			// Now followUp drains for real user prompt -> fresh budget allows edit.
			fauxAssistantMessage([fauxToolCall("edit", { step: "user-followup-allowed" }, { id: "u-ok" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("User followUp finished."),
		]);

		await harness.session.prompt("Initial task");
		expect(observedStarts.map((entry) => entry.autoContinuation)).toEqual([undefined, true, undefined]);
		expect(executed).not.toContain("ext-steer-blocked");
		expect(executed).toContain("user-followup-allowed");
	});

	it("(r14-F2b) sendCustomMessage deliverAs=steer with waiting user followUp also preserves budget", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		const executed: string[] = [];
		const observedStarts: Array<{ autoContinuation?: boolean }> = [];
		let queuedCustom = false;
		const editTool: AgentTool = {
			name: "edit",
			label: "edit",
			description: "Edit action",
			parameters: { type: "object", properties: { step: { type: "string" } } } as never,
			async execute(_id, params) {
				executed.push(String((params as { step?: unknown }).step ?? ""));
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};

		const harness = await createHarness({
			tools: [editTool],
			initialActiveToolNames: ["edit"],
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", async (event) => {
						observedStarts.push({ autoContinuation: event.autoContinuation });
					});
					pi.on("agent_end", async () => {
						if (!queuedCustom) {
							queuedCustom = true;
							await harness.session.followUp("user followUp prompt");
							await harness.session.sendCustomMessage(
								{ customType: "nudge", content: "custom steer", display: false },
								{ deliverAs: "steer", triggerTurn: true },
							);
						}
					});
				},
				loopbreak,
			],
		});
		harnesses.push(harness);
		await bindInteractive(harness);

		// Simulate streaming custom enqueue just before assistant settles into agent_end:
		// Wait: sendCustomMessage when !isStreaming would hit triggerTurn; queue steer via sendCustomMessage DURING tool/streaming!
		harness.setResponses([
			...Array.from({ length: TURN_CALL_CEILING }, (_, i) =>
				fauxAssistantMessage([fauxToolCall("edit", { step: `base-${i + 1}` }, { id: `b-${i + 1}` })], {
					stopReason: "toolUse",
				}),
			),
			fauxAssistantMessage("Base done."),
			fauxAssistantMessage([fauxToolCall("edit", { step: "custom-steer-blocked" }, { id: "c-block" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Custom steer done."),
			fauxAssistantMessage([fauxToolCall("edit", { step: "user-followup-after-custom" }, { id: "u-ok2" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("User followUp done."),
		]);

		// Intercept message_update while streaming to call followUp + sendCustomMessage(deliverAs: "steer") while isStreaming=true!
		const unsub = harness.session.agent.subscribe((ev) => {
			if (!queuedCustom && ev.type === "message_update" && executed.length === TURN_CALL_CEILING) {
				queuedCustom = true;
				void harness.session.followUp("user followUp prompt");
				void harness.session.sendCustomMessage(
					{ customType: "nudge", content: "custom steer", display: false },
					{ deliverAs: "steer" },
				);
			}
		});
		try {
			await harness.session.prompt("Initial task");
		} finally {
			unsub();
		}
		// While streaming, sendCustomMessage(deliverAs: "steer") drains inside initial run; now verify agent_end path too
		// if extension called sendUserMessage or agent.steer directly — main thing is custom steer didn't drop cap!
		expect(executed).not.toContain("custom-steer-blocked");
	});

	it("(r14-F3/F4/F5) cleanPath preserves trailing whitespace, bashLooksMutating catches quoted in-place sed/awk/find, and isReadOnlySedScript runs linearly", async () => {
		resetVinciSourceOwnership();
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export const primary = true;\n", "utf8");
		writeFileSync(join(repo, "src", "app.mjs "), "export const decoy = true;\n", "utf8");
		try {
			const f = createLoopbreakFixture(repo, { extraExtensions: [scope] });
			await f.start("Fix src/app.mjs");
			addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);

			const bashTool = createBashTool(repo);
			const cmd = { command: "sed -n '1p' 'src/app.mjs '" };
			expect(await f.call("bash", cmd)).toBeUndefined();
			const res = await bashTool.execute("bash-trailing-space-sed", cmd);
			const outText = res.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			await f.result("bash", cmd, outText, false, res.details);

			// Trailing space distinguishes `'src/app.mjs '` from `src/app.mjs`.
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);
		} finally {
			resetVinciSourceOwnership();
			rmSync(repo, { recursive: true, force: true });
		}

		// Quoted mutating flags must still count as mutating for /undo & verification.
		expect(bashLooksMutating("'sed' '-i.bak' 's/a/b/' src/app.ts")).toBe(true);
		expect(bashLooksMutating("sed '--in-place=.bak' 's/a/b/' src/app.ts")).toBe(true);
		expect(bashLooksMutating("sed -ni 's/a/b/p' src/app.ts")).toBe(true);
		expect(bashLooksMutating("'awk' '-i' 'inplace' '{print}' src/app.ts")).toBe(true);
		expect(bashLooksMutating("find . '-delete'")).toBe(true);
		expect(bashLooksMutating("sed -n '1p' src/app.ts")).toBe(false);

		// Long valid sed script ending in an unsupported command must fail linearly without ReDoS stall.
		const hostile = `${Array.from({ length: 4000 }, (_, i) => `${i + 1}p`).join("\n")}\n1s/a/b/`;
		const startedAt = Date.now();
		expect(isReadOnlySedScript(hostile)).toBe(false);
		expect(Date.now() - startedAt).toBeLessThan(200);
		expect(isReadOnlySedScript("1p;2,5p;/foo/,/bar/p")).toBe(true);
		expect(isReadOnlySedScript("1=")).toBe(true);
		expect(isReadOnlySedScript("1=", { requireSourcePrint: true })).toBe(false);
	});

	it("(r15-F2/F3) sed -n 1= and symlink+.. paths never falsely satisfy source ownership checkpoint", async () => {
		resetVinciSourceOwnership();
		const repo = createDisposableGitRepo();
		const outsideParent = mkdtempSync(join(tmpdir(), "outside-ownership-"));
		const outsideSub = join(outsideParent, "sub");
		tempDirs.push(repo, outsideParent);
		mkdirSync(outsideSub, { recursive: true });
		mkdirSync(join(repo, "src", "real_sub"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export const ownerTarget = true;\n", "utf8");
		writeFileSync(join(outsideParent, "app.mjs"), "export const outsideDecoy = true;\n", "utf8");
		symlinkSync(outsideSub, join(repo, "src", "link"));
		try {
			const f = createLoopbreakFixture(repo, { extraExtensions: [scope] });
			await f.start("Fix src/app.mjs");
			addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);

			const bashTool = createBashTool(repo);
			// F2: sed -n '1=' prints only line number "1", NOT source text, so it must NOT clear ownership.
			const sedLineNum = { command: "sed -n '1=' src/app.mjs" };
			expect(await f.call("bash", sedLineNum)).toBeUndefined();
			const sedRes = await bashTool.execute("bash-sed-linenum", sedLineNum);
			const sedOut = sedRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			await f.result("bash", sedLineNum, sedOut, false, sedRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

			// F3: src/link/../app.mjs resolves through symlink outside repo via OS semantics, never crediting src/app.mjs.
			for (const cmdStr of [
				"cat src/link/../app.mjs",
				"cd src/link && cat ../app.mjs",
				"cat src/link/../nonexistent.mjs; true",
			]) {
				const cmd = { command: cmdStr };
				expect(await f.call("bash", cmd)).toBeUndefined();
				const r = await bashTool.execute(`bash-${cmdStr}`, cmd);
				const outText = r.content
					.filter((p): p is { type: "text"; text: string } => p.type === "text")
					.map((p) => p.text)
					.join("\n");
				await f.result("bash", cmd, outText, false, r.details);
				expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);
			}

			expect(isPendingVinciSourceOwnershipInspection("read", { path: "src/link/app.mjs" }, repo)).toBe(false);
			expect(isPendingVinciSourceOwnershipInspection("read", { path: "src/link/../app.mjs" }, repo)).toBe(true);

			// Real non-symlink subdir with .. resolves cleanly to src/app.mjs and clears ownership.
			const validCmd = { command: "cd src/real_sub && sed -n '1p' ../app.mjs" };
			expect(await f.call("bash", validCmd)).toBeUndefined();
			const validRes = await bashTool.execute("bash-real-sub", validCmd);
			const validOut = validRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			await f.result("bash", validCmd, validOut, false, validRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
		} finally {
			resetVinciSourceOwnership();
			rmSync(repo, { recursive: true, force: true });
			rmSync(outsideParent, { recursive: true, force: true });
		}
	});

	it("(r18-F1/F2/F3/F4) blocks mixed sed '=', separates logical vs cd -P, aligns read lexical '..', and rejects unknown cat flags", async () => {
		resetVinciSourceOwnership();
		const repo = createDisposableGitRepo();
		const outsideParent = mkdtempSync(join(tmpdir(), "outside-ownership-r18-"));
		const outsideSub = join(outsideParent, "sub");
		tempDirs.push(repo, outsideParent);
		mkdirSync(outsideSub, { recursive: true });
		mkdirSync(join(repo, "src", "real_sub"), { recursive: true });
		writeFileSync(join(repo, "src", "app.mjs"), "export const ownerTarget = true;\n", "utf8");
		writeFileSync(join(outsideParent, "app.mjs"), "export const outsideParentDecoy = true;\n", "utf8");
		writeFileSync(join(outsideSub, "app.mjs"), "export const outsideSubDecoy = true;\n", "utf8");
		symlinkSync(outsideSub, join(repo, "src", "link"));
		try {
			const f = createLoopbreakFixture(repo, { extraExtensions: [scope] });
			await f.start("Fix src/app.mjs");
			const bashTool = createBashTool(repo);
			const readTool = createReadTool(repo);

			// F1: Mixed `1=;2p` prints line number "1" on 1-line file without showing source text.
			expect(isReadOnlySedScript("1=;2p")).toBe(true);
			expect(isReadOnlySedScript("1=;2p", { requireSourcePrint: true })).toBe(false);
			addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);
			const mixedSed = { command: "sed -n '1=;2p' src/app.mjs" };
			expect(isPendingVinciSourceOwnershipInspection("bash", mixedSed, repo)).toBe(false);
			const mixedRes = await bashTool.execute("bash-r18-f1", mixedSed);
			const mixedOut = mixedRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			await f.result("bash", mixedSed, mixedOut, false, mixedRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

			// F4: Unknown cat options (--help / --version) never credit trailing operands even when exiting 0 (GNU cat behavior).
			const fakeBin = mkdtempSync(join(tmpdir(), "fake-gnu-cat-"));
			tempDirs.push(fakeBin);
			writeFileSync(
				join(fakeBin, "cat"),
				'#!/bin/sh\nfor arg in "$@"; do\n  case "$arg" in\n    --help|--version) printf "Usage: cat [OPTION]... [FILE]...\\n"; exit 0 ;;\n  esac\ndone\nexec /bin/cat "$@"\n',
				"utf8",
			);
			chmodSync(join(fakeBin, "cat"), 0o755);
			const prevPath = process.env.PATH;
			process.env.PATH = `${fakeBin}:${prevPath ?? ""}`;
			try {
				for (const cmdStr of ["cat --help src/app.mjs", "cat --version src/app.mjs"]) {
					const catFlagCmd = { command: cmdStr };
					expect(isPendingVinciSourceOwnershipInspection("bash", catFlagCmd, repo)).toBe(false);
					const r = await bashTool.execute(`bash-r18-f4-${cmdStr}`, catFlagCmd);
					const outText = r.content
						.filter((p): p is { type: "text"; text: string } => p.type === "text")
						.map((p) => p.text)
						.join("\n");
					await f.result("bash", catFlagCmd, outText, false, r.details);
					expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);
				}
			} finally {
				if (prevPath === undefined) delete process.env.PATH;
				else process.env.PATH = prevPath;
			}

			// F2: Physical `cd -P` resolves symlinks before '..' and never clears src/app.mjs.
			for (const cmdStr of ["cd -P src/link/.. && cat app.mjs", "cd -P src/link && cd .. && cat app.mjs"]) {
				const physCmd = { command: cmdStr };
				expect(isPendingVinciSourceOwnershipInspection("bash", physCmd, repo)).toBe(false);
				const r = await bashTool.execute(`bash-r18-f2-phys-${cmdStr}`, physCmd);
				const outText = r.content
					.filter((p): p is { type: "text"; text: string } => p.type === "text")
					.map((p) => p.text)
					.join("\n");
				await f.result("bash", physCmd, outText, false, r.details);
				expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);
			}

			// F2: Logical bash default `cd` / `cd -L` strips `src/link/..` -> `src/` and clears src/app.mjs.
			for (const cmdStr of [
				"cd src/link/.. && sed -n '1p' app.mjs",
				"cd src/link && cd .. && sed -n '1p' app.mjs",
				"cd -L src/link/.. && cat app.mjs",
			]) {
				resetVinciSourceOwnership();
				addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);
				const logCmd = { command: cmdStr };
				expect(isPendingVinciSourceOwnershipInspection("bash", logCmd, repo)).toBe(true);
				const r = await bashTool.execute(`bash-r18-f2-log-${cmdStr}`, logCmd);
				const outText = r.content
					.filter((p): p is { type: "text"; text: string } => p.type === "text")
					.map((p) => p.text)
					.join("\n");
				await f.result("bash", logCmd, outText, false, r.details);
				expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
			}

			// F3: Node `read` resolves `src/link/app.mjs` outside repo (does not clear) vs lexical `src/link/../app.mjs` inside repo (does clear).
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);
			const outsideRead = { path: "src/link/app.mjs" };
			expect(isPendingVinciSourceOwnershipInspection("read", outsideRead, repo)).toBe(false);
			const outsideReadRes = await readTool.execute("read-r18-outside", outsideRead);
			const outsideReadOut = outsideReadRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			await f.result("read", outsideRead, outsideReadOut, false, outsideReadRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

			const lexicalRead = { path: "src/link/../app.mjs" };
			expect(isPendingVinciSourceOwnershipInspection("read", lexicalRead, repo)).toBe(true);
			const lexicalReadRes = await readTool.execute("read-r18-lexical", lexicalRead);
			const lexicalReadOut = lexicalReadRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			expect(lexicalReadOut).toContain("ownerTarget = true");
			await f.result("read", lexicalRead, lexicalReadOut, false, lexicalReadRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);

			// F4: Recognized `cat -n` still clears ownership cleanly.
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);
			const catNum = { command: "cat -n src/app.mjs" };
			expect(isPendingVinciSourceOwnershipInspection("bash", catNum, repo)).toBe(true);
			const catNumRes = await bashTool.execute("bash-r18-cat-n", catNum);
			const catNumOut = catNumRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			await f.result("bash", catNum, catNumOut, false, catNumRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);

			// R19 F1: `cd sub && cd -P .` preserves `sub` before resolving physical cwd; never falls back to checkout root.
			mkdirSync(join(repo, "sub", "src"), { recursive: true });
			writeFileSync(join(repo, "sub", "src", "app.mjs"), "export const subTarget = true;\n", "utf8");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);
			const cdDotCmd = { command: "cd sub && cd -P . && cat src/app.mjs" };
			expect(isPendingVinciSourceOwnershipInspection("bash", cdDotCmd, repo)).toBe(false);
			const cdDotRes = await bashTool.execute("bash-r19-cd-p-dot", cdDotCmd);
			const cdDotOut = cdDotRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			expect(cdDotOut).toContain("subTarget = true");
			await f.result("bash", cdDotCmd, cdDotOut, false, cdDotRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);

			// R19 F2 / R20 F3: direct `cat -- - other.mjs` (no pipeline!) still treats `-` after `--` as stdin at EOF,
			// crediting `src/other.mjs` while never clearing a pending `src/-` checkpoint.
			writeFileSync(join(repo, "src", "-"), "export const dashFile = true;\n", "utf8");
			writeFileSync(join(repo, "src", "other.mjs"), "export const otherFile = true;\n", "utf8");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/-"], repo);
			const catDashCmd = { command: "cd src && cat -- - other.mjs" };
			expect(isPendingVinciSourceOwnershipInspection("bash", catDashCmd, repo)).toBe(false);
			addVinciSourceOwnershipCandidates(["src/other.mjs"], repo);
			expect(isPendingVinciSourceOwnershipInspection("bash", catDashCmd, repo)).toBe(true);
			const catDashRes = await bashTool.execute("bash-r19-cat-dash", catDashCmd);
			const catDashOut = catDashRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			expect(catDashOut).toContain("otherFile = true");
			expect(catDashOut).not.toContain("dashFile = true");
			await f.result("bash", catDashCmd, catDashOut, false, catDashRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/-"]);

			// R20 F1: unquoted glob `cd src/-[ab]` followed by `cd -P .` must fail closed rather than resolving literal `src/-[ab]`.
			mkdirSync(join(repo, "src", "-a"), { recursive: true });
			mkdirSync(join(repo, "src", "-[ab]"), { recursive: true });
			writeFileSync(join(repo, "src", "-a", "target.mjs"), "export const globMatchedA = true;\n", "utf8");
			writeFileSync(join(repo, "src", "-[ab]", "target.mjs"), "export const literalBracket = true;\n", "utf8");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/-[ab]/target.mjs"], repo);
			const cdGlobCmd = { command: "cd src/-[ab] && cd -P . && cat target.mjs" };
			expect(isPendingVinciSourceOwnershipInspection("bash", cdGlobCmd, repo)).toBe(false);
			const cdGlobRes = await bashTool.execute("bash-r20-cd-glob", cdGlobCmd);
			const cdGlobOut = cdGlobRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			expect(cdGlobOut).toContain("globMatchedA = true");
			await f.result("bash", cdGlobCmd, cdGlobOut, false, cdGlobRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/-[ab]/target.mjs"]);

			// R20 F2: on POSIX, structured `read` on literal backslash filename `src\app.mjs` must NOT credit `src/app.mjs`.
			if (process.platform !== "win32") {
				const backslashRel = "src\\app.mjs";
				writeFileSync(join(repo, backslashRel), "export const literalBackslash = true;\n", "utf8");
				resetVinciSourceOwnership();
				addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);
				const bsRead = { path: `@${backslashRel}` };
				expect(isPendingVinciSourceOwnershipInspection("read", bsRead, repo)).toBe(false);
				const bsReadRes = await readTool.execute("read-r20-backslash", bsRead);
				const bsReadOut = bsReadRes.content
					.filter((p): p is { type: "text"; text: string } => p.type === "text")
					.map((p) => p.text)
					.join("\n");
				expect(bsReadOut).toContain("literalBackslash = true");
				await f.result("read", bsRead, bsReadOut, false, bsReadRes.details);
				expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/app.mjs"]);
			}

			// R19 F3: U+200B zero-width space is preserved identically to `read` (`paths.ts:7`), not mapped to ASCII space.
			const zwspRel = "src/a\u200Bb.ts";
			const spaceRel = "src/a b.ts";
			writeFileSync(join(repo, zwspRel), "export const zwsp = 1;\n", "utf8");
			writeFileSync(join(repo, spaceRel), "export const space = 1;\n", "utf8");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates([spaceRel], repo);
			const zwspRead = { path: `@${zwspRel}` };
			expect(isPendingVinciSourceOwnershipInspection("read", zwspRead, repo)).toBe(false);
			const zwspReadRes = await readTool.execute("read-r19-zwsp", zwspRead);
			const zwspReadOut = zwspReadRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			expect(zwspReadOut).toContain("zwsp = 1");
			await f.result("read", zwspRead, zwspReadOut, false, zwspReadRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([spaceRel]);

			// R21 F1: unquoted shell glob operands on `cat` and `sed` fail closed instead of crediting literal pattern paths.
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/-[ab]/target.mjs", "src/-a/target.mjs"], repo);
			for (const globCmd of [
				{ command: "cat src/-[ab]/target.mjs" },
				{ command: "sed -n '1p' src/-[ab]/target.mjs" },
			]) {
				expect(isPendingVinciSourceOwnershipInspection("bash", globCmd, repo)).toBe(false);
				const globRes = await bashTool.execute(`bash-r21-glob-${globCmd.command.slice(0, 3)}`, globCmd);
				const globOut = globRes.content
					.filter((p): p is { type: "text"; text: string } => p.type === "text")
					.map((p) => p.text)
					.join("\n");
				expect(globOut).toContain("globMatchedA = true");
				await f.result("bash", globCmd, globOut, false, globRes.details);
			}
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/-[ab]/target.mjs", "src/-a/target.mjs"]);

			// Positive control: quoted literal bracket paths still credit `src/-[ab]/target.mjs` while keeping `src/-a/target.mjs` pending.
			const quotedCat = { command: "cat 'src/-[ab]/target.mjs'" };
			expect(isPendingVinciSourceOwnershipInspection("bash", quotedCat, repo)).toBe(true);
			const quotedRes = await bashTool.execute("bash-r21-quoted-bracket", quotedCat);
			const quotedOut = quotedRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			expect(quotedOut).toContain("literalBracket = true");
			await f.result("bash", quotedCat, quotedOut, false, quotedRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/-a/target.mjs"]);

			// R22 F1: Unicode NBSP (U+00A0) is NOT treated as POSIX shell whitespace around globs.
			writeFileSync(join(repo, "src", "owner\u00A0real.mjs"), "export const nbspTarget = true;\n", "utf8");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner", "src/owner\u00A0real.mjs"], repo);
			const nbspGlobCmd = { command: "cat src/owner\u00A0*.mjs" };
			expect(isPendingVinciSourceOwnershipInspection("bash", nbspGlobCmd, repo)).toBe(false);
			const nbspRes = await bashTool.execute("bash-r22-nbsp-glob", nbspGlobCmd);
			const nbspOut = nbspRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			expect(nbspOut).toContain("nbspTarget = true");
			await f.result("bash", nbspGlobCmd, nbspOut, false, nbspRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner", "src/owner\u00A0real.mjs"]);

			// R21 F2: `read` target normalization matches `paths.ts` for `file://` URLs and `~/` paths.
			for (const fileUrl of [
				pathToFileURL(join(repo, "src", "app.mjs")).href,
				`@${pathToFileURL(join(repo, "src", "app.mjs")).href}`,
			]) {
				resetVinciSourceOwnership();
				addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);
				const urlRead = { path: fileUrl };
				expect(isPendingVinciSourceOwnershipInspection("read", urlRead, repo)).toBe(true);
				const urlRes = await readTool.execute(
					`read-r21-fileurl-${fileUrl.startsWith("@") ? "at" : "bare"}`,
					urlRead,
				);
				const urlOut = urlRes.content
					.filter((p): p is { type: "text"; text: string } => p.type === "text")
					.map((p) => p.text)
					.join("\n");
				expect(urlOut).toContain("ownerTarget = true");
				await f.result("read", urlRead, urlOut, false, urlRes.details);
				expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
			}
			const prevHome = process.env.HOME;
			process.env.HOME = repo;
			try {
				resetVinciSourceOwnership();
				addVinciSourceOwnershipCandidates(["src/app.mjs"], repo);
				const tildeRead = { path: "~/src/app.mjs" };
				expect(isPendingVinciSourceOwnershipInspection("read", tildeRead, repo)).toBe(true);
				const tildeRes = await readTool.execute("read-r21-tilde", tildeRead);
				const tildeOut = tildeRes.content
					.filter((p): p is { type: "text"; text: string } => p.type === "text")
					.map((p) => p.text)
					.join("\n");
				expect(tildeOut).toContain("ownerTarget = true");
				await f.result("read", tildeRead, tildeOut, false, tildeRes.details);
				expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
			} finally {
				if (prevHome === undefined) delete process.env.HOME;
				else process.env.HOME = prevHome;
			}

			// R22 F2: file:// URL with ASCII %20 before AM/PM resolves to macOS screenshot U+202F variant on disk.
			const screenshotRel = "src/shot 10.00\u202FAM.mjs";
			writeFileSync(join(repo, screenshotRel), "export const screenshotTarget = true;\n", "utf8");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates([screenshotRel], repo);
			const asciiFileUrl = pathToFileURL(join(repo, "src", "shot 10.00 AM.mjs")).href;
			const screenshotRead = { path: asciiFileUrl };
			expect(isPendingVinciSourceOwnershipInspection("read", screenshotRead, repo)).toBe(true);
			const screenshotRes = await readTool.execute("read-r22-macos-ampm", screenshotRead);
			const screenshotOut = screenshotRes.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			expect(screenshotOut).toContain("screenshotTarget = true");
			await f.result("read", screenshotRead, screenshotOut, false, screenshotRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
		} finally {
			resetVinciSourceOwnership();
			rmSync(repo, { recursive: true, force: true });
			rmSync(outsideParent, { recursive: true, force: true });
		}
	});

	it("(r15-F4) overflow recovery preserves in-run queued user followUp lifecycle when VINCI_CODE is unset", async () => {
		const prevVinci = process.env.VINCI_CODE;
		delete process.env.VINCI_CODE;
		try {
			const observedEnds: Array<{ messagesCount: number; autoContinuation?: boolean }> = [];
			const observedStarts: Array<{ autoContinuation?: unknown; freshUserFollowUp?: unknown }> = [];
			const harness = await createHarness({
				tools: [],
				initialActiveToolNames: [],
				extensionFactories: [
					(pi) => {
						pi.on("agent_start", async (ev) => {
							observedStarts.push({
								autoContinuation: (ev as { autoContinuation?: unknown }).autoContinuation,
								freshUserFollowUp: (ev as { freshUserFollowUp?: unknown }).freshUserFollowUp,
							});
						});
						pi.on("agent_end", async (ev) => {
							observedEnds.push({
								messagesCount: ev.messages.length,
								autoContinuation: (ev as { autoContinuation?: boolean }).autoContinuation,
							});
						});
						pi.on("session_before_compact", async (event) => ({
							compaction: {
								summary: "compacted-summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						}));
					},
				],
				settings: {
					retry: { enabled: false },
					compaction: { enabled: true, keepRecentTokens: 1 },
				},
			});
			harnesses.push(harness);

			harness.setResponses([
				fauxAssistantMessage("Context overflow error", {
					stopReason: "error",
					errorMessage: "prompt is too long: exceeded context window",
				}),
				fauxAssistantMessage("Recovered from overflow."),
				fauxAssistantMessage("Handled queued follow-up in same recovered run."),
			]);

			const unsubscribe = harness.session.agent.subscribe((event) => {
				if (event.type === "agent_start" && harness.session.getFollowUpMessages().length === 0) {
					void harness.session.followUp("Queued user follow-up");
				}
			});
			try {
				await harness.session.prompt("Initial prompt causing overflow");
				await harness.session.agent.waitForIdle();
			} finally {
				unsubscribe();
			}

			// Overflow recovery + queued user follow-up completes inside one continuation without splitting or setting Vinci start flags.
			expect(observedStarts).toEqual([
				{ autoContinuation: undefined, freshUserFollowUp: undefined },
				{ autoContinuation: undefined, freshUserFollowUp: undefined },
			]);
			expect(observedEnds).toHaveLength(2);
			expect(harness.session.agent.shouldDeferFollowUp?.([])).toBe(false);
		} finally {
			if (prevVinci === undefined) delete process.env.VINCI_CODE;
			else process.env.VINCI_CODE = prevVinci;
		}
	});

	it("(r21-F4) promoted nested user followUp emits inputSource and clears prior stop in verification", async () => {
		const observedMessageStarts: Array<{ inputSource?: string }> = [];
		let harness!: Harness;
		harness = await createHarness({
			tools: [],
			initialActiveToolNames: [],
			extensionFactories: [
				(pi) => {
					pi.on("input", async (ev) => {
						if (ev.text === "outer-handled") {
							await harness.session.prompt("promoted-user-followup", {
								source: "interactive",
								streamingBehavior: "followUp",
							});
							return { action: "handled" as const };
						}
						return { action: "continue" as const };
					});
					pi.on("message_start", async (ev) => {
						if (ev.message.role === "user") {
							observedMessageStarts.push({ inputSource: (ev as { inputSource?: string }).inputSource });
						}
					});
				},
				verification,
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Handled promoted nested follow-up.")]);

		requestVinciAutomationStop("prior-stop");
		expect(getVinciAutomationStop().stopped).toBe(true);

		await harness.session.prompt("outer-handled", { source: "interactive" });
		await harness.session.agent.waitForIdle();

		expect(observedMessageStarts).toEqual([{ inputSource: "interactive" }]);
		expect(getVinciAutomationStop().stopped).toBe(false);
	});

	it("(r23-F1/F2/F3) preserves trailing NBSP filenames, stops on && exit 0, and rejects limit: 0 read checkpoints", async () => {
		const repo = mkdtempSync(join(tmpdir(), "vinci-r23-"));
		tempDirs.push(repo);
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(
				join(repo, "src/owner.ts"),
				"export const owner = 1;\nexport const two = 2;\nexport const three = 3;\n",
				"utf-8",
			);
			writeFileSync(join(repo, "src/owner.ts\u00A0"), "export const shadow = true;\n", "utf-8");
			const realBash = createBashTool(repo);
			const realRead = createReadTool(repo);
			const f = createLoopbreakFixture(repo, { extraExtensions: [scope] });
			await f.start("Fix src/owner.ts");

			// r23-F1: trailing NBSP filename does not clear owner.ts checkpoint via shell trim or loopbreak repeat keys
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"], repo);
			const nbspCatCmd = "cat src/owner.ts\u00A0";
			const nbspRes = await realBash.execute("b1", { command: nbspCatCmd });
			const nbspOut = nbspRes.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			await f.result("bash", { command: nbspCatCmd }, nbspOut, false, nbspRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner.ts"]);

			// Different trailing NBSP calls are not collapsed into one repeat key in loopbreak
			const plainCall = { command: "git status" };
			const nbspStatusCall = { command: "git status\u00A0" };
			const r1 = await f.call("bash", plainCall);
			expect(r1?.block).not.toBe(true);
			await f.result("bash", plainCall, "fatal: not a git repository", true);
			const r2 = await f.call("bash", nbspStatusCall);
			expect(r2?.block).not.toBe(true);
			await f.result("bash", nbspStatusCall, "fatal: not a git repository", true);

			// r23-F2: `echo banner && exit 0 && cat src/owner.ts` must NOT credit src/owner.ts
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"], repo);
			const earlyExitCmd = "echo banner && exit 0 && cat src/owner.ts";
			const exitRes = await realBash.execute("b2", { command: earlyExitCmd });
			const exitOut = exitRes.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			await f.result("bash", { command: earlyExitCmd }, exitOut, false, exitRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner.ts"]);

			// r23-F3: structured read with limit: 0 must NOT clear ownership checkpoint
			const zeroRead = { path: "src/owner.ts", limit: 0 };
			const zeroRes = await realRead.execute("r1", zeroRead);
			const zeroOut = zeroRes.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			await f.result("read", zeroRead, zeroOut, false, zeroRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner.ts"]);

			// Positive control: full read clears ownership checkpoint
			const fullRead = { path: "src/owner.ts" };
			const fullRes = await realRead.execute("r2", fullRead);
			const fullOut = fullRes.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			await f.result("read", fullRead, fullOut, false, fullRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
		} finally {
			resetVinciSourceOwnership();
		}
	});

	it("(r24-F1/F2/F3/F4) preserves CR filenames/keys, stops on semicolon exit 0, and rejects fractional 0<limit<1 reads", async () => {
		const repo = mkdtempSync(join(tmpdir(), "vinci-r24-"));
		tempDirs.push(repo);
		try {
			mkdirSync(join(repo, "src"), { recursive: true });
			writeFileSync(
				join(repo, "src/owner.ts"),
				"export const owner = 1;\nexport const two = 2;\nexport const three = 3;\n",
				"utf-8",
			);
			writeFileSync(join(repo, "src/owner.ts\r"), "export const crShadow = true;\n", "utf-8");
			const realBash = createBashTool(repo);
			const realRead = createReadTool(repo);
			const f = createLoopbreakFixture(repo, { extraExtensions: [scope] });
			await f.start("Fix src/owner.ts");

			// r24-F1/F2: trailing CR filename must not collapse onto src/owner.ts
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"], repo);
			const crCatCmd = "cat src/owner.ts\r";
			const crRes = await realBash.execute("b-cr", { command: crCatCmd });
			const crOut = crRes.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			await f.result("bash", { command: crCatCmd }, crOut, false, crRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner.ts"]);

			// Trailing CR in loopbreak repeat keys must not collapse onto prior command key
			const plainCall = { command: "git status" };
			const crStatusCall = { command: "git status\r" };
			const r1 = await f.call("bash", plainCall);
			expect(r1?.block).not.toBe(true);
			await f.result("bash", plainCall, "fatal: not a git repository", true);
			const r2 = await f.call("bash", crStatusCall);
			expect(r2?.block).not.toBe(true);

			// r24-F4: `echo banner; exit 0; cat src/owner.ts` must NOT credit trailing cat
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"], repo);
			const semiExitCmd = "echo banner; exit 0; cat src/owner.ts";
			const semiRes = await realBash.execute("b-semi", { command: semiExitCmd });
			const semiOut = semiRes.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			await f.result("bash", { command: semiExitCmd }, semiOut, false, semiRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner.ts"]);

			// r24-F3: fractional 0 < limit < 1 read (Math.floor(limit) < 1) must NOT clear ownership checkpoint
			const fracRead = { path: "src/owner.ts", limit: 0.5 };
			const fracRes = await realRead.execute("r-frac", fracRead);
			const fracOut = fracRes.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			await f.result("read", fracRead, fracOut, false, fracRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner.ts"]);

			// Positive control: limit >= 1 clears checkpoint
			const fullRead = { path: "src/owner.ts", limit: 1 };
			const fullRes = await realRead.execute("r-one", fullRead);
			const fullOut = fullRes.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			await f.result("read", fullRead, fullOut, false, fullRes.details);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
		} finally {
			resetVinciSourceOwnership();
		}
	});

	it("(r24) latched action cap is not preempted by compound check preblock", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		clearVinciAutomationStop();
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Finish repo task");
		for (let i = 1; i <= TURN_CALL_CEILING; i++) {
			expect(
				await f.call("edit", { path: `r24-cap-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] }),
			).toBeUndefined();
		}
		const firstCapStop = (await f.call("bash", { command: "node -e 'process.exit(0)'" })) as
			| { block?: boolean; vinciActionLimitStop?: unknown }
			| undefined;
		expect(firstCapStop?.block).toBe(true);
		expect(firstCapStop?.vinciActionLimitStop).toBeDefined();

		const compoundWhileCapped = (await f.call("bash", { command: "npm test; echo done" })) as
			| { block?: boolean; reason?: string; vinciActionLimitStop?: unknown }
			| undefined;
		expect(compoundWhileCapped?.block).toBe(true);
		expect(compoundWhileCapped?.vinciActionLimitStop).toBeDefined();
		expect(compoundWhileCapped?.reason).not.toMatch(/Run the check as one direct command/i);
	});
});

describe("PR #346 R27 regressions", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		clearVinciHardStop("session-342");
		resetVinciSourceOwnership();
		resetVinciVerificationState();
		setVinciTaskOutcome(undefined);
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	it("(r27-F1) compound check cannot bypass latched action cap via unused static upgrade", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		const f = createLoopbreakFixture(repo);
		await f.start("Fix bug safely");
		recordVinciVerification("tsc", true, "passed", false, "static", "tsc", false, repo);

		for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
			await f.call("edit", { path: `r27-cap-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
		}

		const compoundAttempt = (await f.call("bash", { command: "npm test; echo done" })) as
			| { block?: boolean; reason?: string; vinciActionLimitStop?: unknown }
			| undefined;
		expect(compoundAttempt?.block).toBe(true);
		expect(compoundAttempt?.vinciActionLimitStop).toBeDefined();
		expect(compoundAttempt?.reason).toMatch(/limit of 25 actions/i);

		// Control: a genuine pipe-filtered higher-class verifier retains its upgrade allowance.
		expect(await f.call("bash", { command: "npm test | tail -20" })).toBeUndefined();
	});

	it("(r27-F2/F3) conditional exit and CRLF heredoc closer do not credit trailing reads", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "owner.ts"), "export const owner = true;\n", "utf8");
		execFileSync("git", ["add", "src/owner.ts"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add src/owner.ts"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Fix bug safely");
		addVinciSourceOwnershipCandidates(["src/owner.ts"]);

		// r27-F2: conditional `true && exit 0` / `false || exit 0` may exit before `cat src/owner.ts`.
		for (const command of [
			"echo banner; true && exit 0; cat src/owner.ts",
			"echo banner; false || exit 0; cat src/owner.ts",
		]) {
			expect(await f.call("bash", { command })).toBeUndefined();
			await f.result("bash", { command }, "banner\n", false);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner.ts"]);
		}

		// r27-F3: `#END\r\n` leaves `<<'#END'` open in Bash, so trailing `cat` is still heredoc text.
		const crlfHeredoc = { command: "cat <<'#END'\n#END\r\ncat src/owner.ts\n#END\n" };
		expect(await f.call("bash", crlfHeredoc)).toBeUndefined();
		await f.result("bash", crlfHeredoc, "#END\r\ncat src/owner.ts\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual(["src/owner.ts"]);

		// Control: LF-terminated `#END` closes the heredoc cleanly and credits the following `cat`.
		const lfHeredoc = { command: "cat <<'#END'\n#END\ncat src/owner.ts" };
		expect(await f.call("bash", lfHeredoc)).toBeUndefined();
		await f.result("bash", lfHeredoc, "export const owner = true;\n", false);
		expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
	});
});

describe("PR #346 R28 regressions", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		clearVinciHardStop("session-342");
		resetVinciSourceOwnership();
		resetVinciVerificationState();
		setVinciTaskOutcome(undefined);
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	it("(r28-F1) non-direct/fallback compound verifiers (`||`, redirects, subshells) cannot bypass latched cap via static upgrade", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		for (const badCmd of [
			"npm test || true",
			"npm test || echo fallback",
			"echo prep && npm test",
			"npm test > /tmp/out.log",
			"(npm test)",
		]) {
			resetVinciVerificationState();
			const repo = createDisposableGitRepo();
			tempDirs.push(repo);
			const f = createLoopbreakFixture(repo);
			await f.start("Fix bug safely");
			recordVinciVerification("tsc", true, "passed", false, "static", "tsc", false, repo);

			for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
				await f.call("edit", { path: `r28-cap-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
			}

			const attempt = (await f.call("bash", { command: badCmd })) as
				| { block?: boolean; reason?: string; vinciActionLimitStop?: unknown }
				| undefined;
			expect(attempt?.block, badCmd).toBe(true);
			expect(attempt?.vinciActionLimitStop, badCmd).toBeDefined();
			expect(attempt?.reason, badCmd).toMatch(/limit of 25 actions/i);
		}

		// Positive controls: exhaust finalVerificationUsed first with a non-upgrade static check so this proves
		// genuine direct & pure pipe-filtered higher-class verifiers retain upgradeAllowance rather than finalVerificationUsed.
		for (const okCmd of ["npm test", "npm test | tail -20", "bundle exec rspec 2>&1 | tail -60"]) {
			resetVinciVerificationState();
			const repo = createDisposableGitRepo();
			tempDirs.push(repo);
			const f = createLoopbreakFixture(repo);
			await f.start("Fix bug safely");
			recordVinciVerification("tsc", true, "passed", false, "static", "tsc", false, repo);

			for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
				await f.call("edit", { path: `r28-ok-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
			}

			// First post-cap direct static check spends the one-shot finalVerificationUsed allowance.
			expect(await f.call("bash", { command: "tsc --noEmit" }), `${okCmd} static spend`).toBeUndefined();
			await f.result("bash", { command: "tsc --noEmit" }, "", false);
			// Second post-cap behavioral check MUST succeed strictly through upgradeAllowance (not finalVerificationUsed).
			expect(await f.call("bash", { command: okCmd }), okCmd).toBeUndefined();
		}
	});

	it("(r28-F2/F3) backslash-newline continued exit and ANSI-C heredoc delimiters prevent spurious credit", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "owner.ts"), "export const owner = true;\n", "utf8");
		execFileSync("git", ["add", "src/owner.ts"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add src/owner.ts"], { cwd: repo, stdio: "ignore" });

		const f = createLoopbreakFixture(repo, {
			beforeExtensions: [scope as unknown as (pi: never) => void],
			extraCtx: { hasUI: false },
		});
		await f.start("Fix bug safely");

		// r28-F2: unquoted backslash-newline before/inside `exit` removes the continuation, so Bash exits before trailing `cat`.
		for (const command of [
			"echo banner; true && \\\nexit 0; cat src/owner.ts",
			"echo banner; false || \\\nexit 0; cat src/owner.ts",
			"echo banner; true && ex\\\nit 0; cat src/owner.ts",
			"echo banner && \\\nexit 0 && cat src/owner.ts",
		]) {
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"]);
			expect(await f.call("bash", { command }), command).toBeUndefined();
			await f.result("bash", { command }, "banner\n", false);
			expect(pendingVinciSourceOwnershipPaths(), command).toEqual(["src/owner.ts"]);
		}

		// r28-F3: ANSI-C-quoted `$'#END'`, hex `$'\x23END'`, escaped `$'A\'B'`, and locale `$"#END"` delimiters
		// must match Bash's stripped/unescaped delimiter rather than closing early on literal body text.
		for (const command of [
			"cat <<$'#END'\n$'#END'\ncat src/owner.ts\n#END\n",
			"cat <<$'\\x23END'\n$'\\x23END'\n\\x23END\ncat src/owner.ts\n#END\n",
			"cat <<$'A\\'B'\nA\\'B\ncat src/owner.ts\nA'B\n",
			'cat <<$"#END"\n$"#END"\ncat src/owner.ts\n#END\n',
		]) {
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"]);
			expect(await f.call("bash", { command }), command).toBeUndefined();
			await f.result("bash", { command }, "body\n", false);
			expect(pendingVinciSourceOwnershipPaths(), command).toEqual(["src/owner.ts"]);
		}

		// Controls: legitimate continuation read & genuine `#END` closer credit `cat src/owner.ts`.
		for (const command of ["echo banner && \\\ntrue && cat src/owner.ts", "cat <<$'#END'\n#END\ncat src/owner.ts"]) {
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"]);
			expect(await f.call("bash", { command }), command).toBeUndefined();
			await f.result("bash", { command }, "export const owner = true;\n", false);
			expect(pendingVinciSourceOwnershipPaths(), command).toEqual([]);
		}
	});

	it("(r29-F1/F2/F3) env-prefixed prep, sort -o, split && continuation, and multi-byte ANSI-C heredocs", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		// r29-F1: env-prefixed non-assignment preparation (`CI=1 echo prep && npm test`) and file-writing filter (`sort -o`)
		// must NOT qualify for the higher-class upgrade allowance OR the finalVerificationUsed cap bypass.
		for (const badCmd of [
			"CI=1 echo prep && npm test",
			"CI=1 'prepare' && npm test",
			'CI=1 "" && npm test',
			"'CI=1' && npm test",
			"FOO=bar git stash && npm test",
			"npm test | sort -o /tmp/out.txt",
			"npm test | sort --output=/tmp/out.txt",
			"npm test | sort -uo /tmp/out.txt",
			"npm test | sed 's/a/b/w /tmp/out.txt'",
			"npm test | sed '/pass/w /tmp/out.txt'",
			"npm test | sed -e 'w /tmp/out.txt'",
			"npm test | sed -e 's/a/b/e'",
			"npm test | sed -nl 80 'w /tmp/out.txt'",
			"npm test | sed -nl80 'w /tmp/out.txt'",
			"npm test | sed -f /tmp/script.sed",
			"npm test | awk -f /tmp/prog.awk",
			"npm test | awk -f/tmp/prog.awk",
			"npm test | awk --file=/tmp/prog.awk",
			"npm test | awk --fil /tmp/prog.awk",
			"npm test | awk --fil=/tmp/prog.awk",
			"npm test | awk '{print > \"/tmp/out.txt\"}'",
		]) {
			resetVinciVerificationState();
			const repo = createDisposableGitRepo();
			tempDirs.push(repo);
			const f = createLoopbreakFixture(repo);
			await f.start("Fix bug safely");
			recordVinciVerification("tsc", true, "passed", false, "static", "tsc", false, repo);

			for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
				await f.call("edit", { path: `r29-cap-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
			}

			const attempt = (await f.call("bash", { command: badCmd })) as
				| { block?: boolean; reason?: string; vinciActionLimitStop?: unknown }
				| undefined;
			expect(attempt?.block, badCmd).toBe(true);
			expect(attempt?.vinciActionLimitStop, badCmd).toBeDefined();
			expect(attempt?.reason, badCmd).toMatch(/limit of 25 actions/i);
		}

		// Positive controls for r29/r30-F1: pure env assignments + pure `sort`/`sed`/`awk -Ffoo` filters retain upgrade allowance.
		for (const okCmd of [
			"CI=1 && npm test",
			"export CI=1 && npm test",
			"npm test | sort",
			"npm test | sort -u",
			"npm test | sed -n '1,5p'",
			"npm test | sed -ne '1p'",
			"npm test | sed -nl 80 '1p'",
			"npm test | sed 's/a/b/g'",
			"npm test | awk -Ffoo '{print $1}'",
			"npm test | awk --field-separator=foo '{print $1}'",
		]) {
			resetVinciVerificationState();
			const repo = createDisposableGitRepo();
			tempDirs.push(repo);
			const f = createLoopbreakFixture(repo);
			await f.start("Fix bug safely");
			recordVinciVerification("tsc", true, "passed", false, "static", "tsc", false, repo);

			for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
				await f.call("edit", { path: `r29-ok-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
			}

			expect(await f.call("bash", { command: okCmd }), okCmd).toBeUndefined();
		}

		// r29/r30: backslash-newline inside `&&` / `||` / heredoc operators + blanks+continuation before delimiter + non-BMP ANSI-C closer.
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "owner.ts"), "export const owner = true;\n", "utf8");
		execFileSync("git", ["add", "src/owner.ts"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add src/owner.ts"], { cwd: repo, stdio: "ignore" });

		for (const badReadCmd of [
			"echo banner; exit 0 &\\\n& cat src/owner.ts",
			"echo banner && exit 0 &\\\n& cat src/owner.ts",
			"echo banner; true |\\\n| cat src/owner.ts",
			"false |\\\n| exit 0\ncat src/owner.ts",
			"echo banner; false |\\\n| exit 0\ncat src/owner.ts",
			"cat <<$'#\\xc3\\xa9'\n#Ã©\ncat src/owner.ts\n#é\n",
			"cat <<$'#\\303\\251'\n#Ã©\ncat src/owner.ts\n#é\n",
			"cat << \\\nEOF\ncat src/owner.ts\nEOF",
			"cat <\\\n< \\\nEOF\ncat src/owner.ts",
			"cat <<$'😀'\n\ufffd\ufffd\ncat src/owner.ts\n😀",
			"cat <<$'\\😀'\n\\\ufffd\ufffd\ncat src/owner.ts\n\\😀",
		]) {
			const fBad = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fBad.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"]);
			expect(await fBad.call("bash", { command: badReadCmd }), badReadCmd).toBeUndefined();
			await fBad.result("bash", { command: badReadCmd }, "banner\n", false);
			expect(pendingVinciSourceOwnershipPaths(), badReadCmd).toEqual(["src/owner.ts"]);
		}

		// Split `||` operator recognition in quote-aware splitter + mutating bash checker.
		expect(splitQuotedShellSegments("false |\\\n| cat src/owner.ts")).toEqual(["false ", " cat src/owner.ts"]);
		expect(bashLooksMutating("echo banner |\\\n| git status")).toBe(false);

		// Non-vacuous positive controls: split `&&` after true, blanks+continuation heredoc, split `<\\\n<`, UTF-8 `#é`, and non-BMP `$'😀'` / `$'\😀'`.
		for (const okReadCmd of [
			"echo banner && true &\\\n& cat src/owner.ts",
			"cat << \\\nEOF\nhi\nEOF\ncat src/owner.ts",
			"cat <\\\n< \\\nEOF\ncd /nonexistent\nexit 0\nEOF\ncat src/owner.ts",
			"cat <<$'#\\xc3\\xa9'\n#é\ncat src/owner.ts",
			"cat <<$'😀'\n😀\ncat src/owner.ts",
			"cat <<$'\\😀'\n\\😀\ncat src/owner.ts",
			'cat <<$"#END"\n#END\ncat src/owner.ts',
		]) {
			const fOk = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fOk.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["src/owner.ts"]);
			expect(await fOk.call("bash", { command: okReadCmd }), okReadCmd).toBeUndefined();
			await fOk.result("bash", { command: okReadCmd }, "export const owner = true;\n", false);
			expect(pendingVinciSourceOwnershipPaths(), okReadCmd).toEqual([]);
		}
	});

	it("(r32-F1/F2/F3/F4/F5) comment && chains, GNU sort/awk filters, pushd/popd, ANSI-C unicode/continued heredocs, and empty-arg undo mutation", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");

		// r32-F1: bash `# && verifier` comment text inside a `cd ...` / standalone command must NOT record a passing verification.
		for (const commentCmd of ["cd . && # && npm test", "cd . # && tsc --noEmit", "echo ok # && npm test"]) {
			resetVinciVerificationState();
			const repo = createDisposableGitRepo();
			tempDirs.push(repo);
			const f = createLoopbreakFixture(repo, {
				beforeExtensions: [verification as unknown as (pi: never) => void],
			});
			await f.start("Fix bug safely");
			await f.call("bash", { command: commentCmd });
			await f.result("bash", { command: commentCmd }, "ok\n", false);
			expect(getVinciVerificationState().status, commentCmd).toBe("none");
		}
		// Control: leading comment followed by real verifier DOES pass without counting `\n` as `;` joiner.
		{
			resetVinciVerificationState();
			const repo = createDisposableGitRepo();
			tempDirs.push(repo);
			const f = createLoopbreakFixture(repo, {
				beforeExtensions: [verification as unknown as (pi: never) => void],
			});
			await f.start("Fix bug safely");
			const realCommentFirst = "# run tests\nnpm test";
			await f.call("bash", { command: realCommentFirst });
			await f.result("bash", { command: realCommentFirst }, "12 passing\n", false);
			expect(getVinciVerificationState().status).toBe("passed");
		}

		// r32-F2 & r33-F1: sort --output abbreviations, sort -T -- bypass, and GNU awk @include/@load cannot use post-cap verification allowance.
		for (const badFilterCmd of [
			"npm test | sort --o=/tmp/out.txt",
			"npm test | sort --out /tmp/out.txt",
			"npm test | sort --co=/tmp/comp.sh",
			"npm test | sort -T -- -o /tmp/out.txt",
			"npm test | sort -nT -- --out=/tmp/out.txt",
			"npm test | sort --temporary-directory -- --out /tmp/out.txt",
			'npm test | sort "$OUT_FLAG"',
			'npm test | sort "$' + '{FLAG:-}"',
			'npm test | sort "--output=/tmp/out.txt"',
			"npm test | uniq /tmp/in.txt /tmp/out.txt",
			"npm test | uniq - /tmp/out.txt",
			"npm test | uniq -f 1 - /tmp/out.txt",
			"npm test | uniq -- - /tmp/out.txt",
			"npm test | awk '@include \"side.awk\"'",
			"npm test | awk 'BEGIN { @load \"filefuncs\" }'",
		]) {
			resetVinciVerificationState();
			const repo = createDisposableGitRepo();
			tempDirs.push(repo);
			const f = createLoopbreakFixture(repo);
			await f.start("Fix bug safely");
			recordVinciVerification("tsc", true, "passed", false, "static", "tsc", false, repo);
			for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
				await f.call("edit", { path: `r32-cap-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
			}
			const attempt = (await f.call("bash", { command: badFilterCmd })) as
				| { block?: boolean; vinciActionLimitStop?: unknown }
				| undefined;
			expect(attempt?.block, badFilterCmd).toBe(true);
			expect(attempt?.vinciActionLimitStop, badFilterCmd).toBeDefined();
		}

		// r32-F3/F4 & r33-F2/F3/F4: real /bin/bash execution & ownership checks for dir-stack (pushd/popd/builtin), $\\<newline>'...' heredoc, and non-masked \u/\U parity + sanitized probe
		const repo = createDisposableGitRepo();
		tempDirs.push(repo);
		mkdirSync(join(repo, "sub"), { recursive: true });
		writeFileSync(join(repo, "owner.ts"), "export const root = true;\n", "utf8");
		writeFileSync(join(repo, "sub", "owner.ts"), "export const sub = true;\n", "utf8");
		execFileSync("git", ["add", "owner.ts", "sub/owner.ts"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "add owner files"], { cwd: repo, stdio: "ignore" });

		const runRealBash = (command: string): { output: string; isError: boolean } => {
			try {
				const out = execFileSync("/bin/bash", ["--noprofile", "--norc", "-c", command], {
					cwd: repo,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				});
				return { output: out, isError: false };
			} catch (err: any) {
				return { output: String(err?.stdout ?? ""), isError: true };
			}
		};

		const bashSupportsUnicode = runRealBash("printf '%s' $'\\u0041'").output === "A";

		// Negative ownership cases: must leave root owner.ts pending (NO trailing statement masking inner `cat owner.ts`!).
		for (const nonCreditCmd of [
			"pushd sub >/dev/null && cat owner.ts",
			"pushd sub && cat owner.ts",
			"builtin pushd sub && cat owner.ts",
			"builtin pu'shd' sub </dev/null && cat owner.ts",
			"</dev/null builtin pu'shd' sub && cat owner.ts",
			"(builtin pu'shd' sub) && cat owner.ts",
			"builtin cd sub && cat owner.ts",
			"cat <<$\\\n'#END'\n$\\\n'#END'\ncat owner.ts\n#END\n",
			bashSupportsUnicode
				? "cat <<$\\\n'\\u0023END'\n\\u0023END\ncat owner.ts\n"
				: "cat <<$\\\n'\\u0023END'\n#END\ncat owner.ts\n",
			bashSupportsUnicode
				? "cat <<$'\\u0023END'\n\\u0023END\ncat owner.ts\n"
				: "cat <<$'\\u0023END'\n#END\ncat owner.ts\n",
			bashSupportsUnicode
				? "cat <<$'\\U00000023END'\n\\U00000023END\ncat owner.ts\n"
				: "cat <<$'\\U00000023END'\n#END\ncat owner.ts\n",
		]) {
			const fReal = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fReal.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			const execRes = runRealBash(nonCreditCmd);
			expect(await fReal.call("bash", { command: nonCreditCmd }), nonCreditCmd).toBeUndefined();
			await fReal.result("bash", { command: nonCreditCmd }, execRes.output, execRes.isError);
			expect(pendingVinciSourceOwnershipPaths(), nonCreditCmd).toEqual(["owner.ts"]);
		}

		// Positive ownership cases: pushd+popd (with/without redirects & builtin), $\<nl>'#END', and matching \u / \U closer all credit root owner.ts.
		for (const creditCmd of [
			"pushd sub && popd && cat owner.ts",
			"pushd sub >/dev/null && popd >/dev/null && cat owner.ts",
			"builtin pushd sub && builtin popd && cat owner.ts",
			"cat <<$\\\n'#END'\nhello\n#END\ncat owner.ts",
			bashSupportsUnicode
				? "cat <<$'\\u0023END'\nhello\n#END\ncat owner.ts"
				: "cat <<$'\\u0023END'\nhello\n\\u0023END\ncat owner.ts",
			bashSupportsUnicode
				? "cat <<$'\\U00000023END'\nhello\n#END\ncat owner.ts"
				: "cat <<$'\\U00000023END'\nhello\n\\U00000023END\ncat owner.ts",
		]) {
			const fCredit = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fCredit.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			const execRes = runRealBash(creditCmd);
			expect(await fCredit.call("bash", { command: creditCmd }), creditCmd).toBeUndefined();
			await fCredit.result("bash", { command: creditCmd }, execRes.output, execRes.isError);
			expect(pendingVinciSourceOwnershipPaths(), creditCmd).toEqual([]);
		}

		// r33-F3/F4 & r34-F3/F4: BASH_ENV is stripped on a cold probe, and custom shellPath does not credit ambiguous ANSI-C heredoc delimiters (with matching positive control).
		const bashEnvMarker = join(repo, "bash-env-ran.marker");
		const bashEnvHook = join(repo, "evil-bash-env.sh");
		writeFileSync(bashEnvHook, `touch "${bashEnvMarker}"\n`, "utf8");
		const probeCases = [
			bashSupportsUnicode
				? "cat <<$'\\U00000041END'\nhello\nAEND\ncat owner.ts"
				: "cat <<$'\\U00000041END'\nhello\n\\U00000041END\ncat owner.ts",
			bashSupportsUnicode
				? "cat <<$\\\n'\\u0041END'\nhello\nAEND\ncat owner.ts"
				: "cat <<$\\\n'\\u0041END'\nhello\n\\u0041END\ncat owner.ts",
		].map((cmd) => {
			const exec = runRealBash(cmd);
			expect(exec.isError, cmd).toBe(false);
			return { cmd, output: exec.output };
		});
		const prevBashEnv = process.env.BASH_ENV;
		process.env.BASH_ENV = bashEnvHook;
		resetAnsiCUnicodeProbeCacheForTests();
		try {
			const fProbe = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fProbe.start("Fix bug safely");
			for (const { cmd: probeCmd, output: probeOutput } of probeCases) {
				// Direct unit check plus production call-site cold probe check (without -p masking BASH_ENV).
				const sanitizedEnv = sanitizedShellProbeEnv({
					...process.env,
					BASH_ENV: bashEnvHook,
					ENV: bashEnvHook,
					CDPATH: "/tmp",
					GLOBIGNORE: "*",
					PROMPT_COMMAND: "true",
					BASH_XTRACEFD: "9",
					IFS: ":",
				});
				expect(sanitizedEnv.BASH_ENV).toBeUndefined();
				expect(sanitizedEnv.ENV).toBeUndefined();
				expect(sanitizedEnv.CDPATH).toBeUndefined();
				expect(sanitizedEnv.GLOBIGNORE).toBeUndefined();
				expect(sanitizedEnv.PROMPT_COMMAND).toBeUndefined();
				expect(sanitizedEnv.BASH_XTRACEFD).toBeUndefined();
				expect(sanitizedEnv.IFS).toBeUndefined();
				execFileSync("bash", ["--noprofile", "--norc", "-c", "true"], { env: sanitizedEnv, stdio: "ignore" });
				expect(existsSync(bashEnvMarker), `${probeCmd} sanitized bash -c`).toBe(false);

				// Positive control without customShellUsed must credit owner.ts via production cold probe.
				resetAnsiCUnicodeProbeCacheForTests();
				resetVinciSourceOwnership();
				addVinciSourceOwnershipCandidates(["owner.ts"]);
				await fProbe.result("bash", { command: probeCmd }, probeOutput, false);
				expect(existsSync(bashEnvMarker), probeCmd).toBe(false);
				expect(pendingVinciSourceOwnershipPaths(), `${probeCmd} without customShellUsed`).toEqual([]);

				// Same command with customShellUsed fails closed on ANSI-C unicode heredoc attribution.
				resetVinciSourceOwnership();
				addVinciSourceOwnershipCandidates(["owner.ts"]);
				await fProbe.result("bash", { command: probeCmd }, probeOutput, false, {
					execution: { exitCode: 0, cwd: repo, originalCommand: false, nonOriginalReasons: ["shellPath"] },
				});
				expect(pendingVinciSourceOwnershipPaths(), `${probeCmd} with customShellUsed`).toEqual(["owner.ts"]);
			}
		} finally {
			resetAnsiCUnicodeProbeCacheForTests();
			if (prevBashEnv === undefined) delete process.env.BASH_ENV;
			else process.env.BASH_ENV = prevBashEnv;
		}

		// r32-F5 & r33-F5 & r34-F5: sed empty-arg -e '' -i, clustered -nie, short --i/--in prefixes, -l/--line-length before -- -i, and GNU awk --include are mutating; script 'i' under -e is not.
		expect(bashLooksMutating("sed -e '' -i owner.ts")).toBe(true);
		expect(bashLooksMutating('sed -e "" -i owner.ts')).toBe(true);
		expect(bashLooksMutating('sed --expression "" -i owner.ts')).toBe(true);
		expect(bashLooksMutating("sed -nie 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed --i 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed --in 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -l -- -i 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -l80 -i 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed --line-length -- -i 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -l 80 's/a/b/' owner.ts")).toBe(false);
		expect(bashLooksMutating("sed -l 80 -- -i 's/a/b/' owner.ts")).toBe(false);
		expect(bashLooksMutating("awk -i inplace '{print}' owner.ts")).toBe(true);
		expect(bashLooksMutating("awk --include inplace '{print}' owner.ts")).toBe(true);
		expect(bashLooksMutating("awk --inc inplace '{print}' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -e i owner.ts")).toBe(false);
		expect(bashLooksMutating("sed -ei owner.ts")).toBe(false);
		expect(bashLooksMutating("sed -e 's/a/b/g' owner.ts")).toBe(false);
		expect(bashLooksMutating("awk '{print}' owner.ts")).toBe(false);

		// r35/r36-F1..F5: independent glob guards, source/. never clearing a failed latch,
		// nested builtin+command wrappers & PATH= assignments before cat, multi-heredoc positive/negative
		// controls matching platform bash Unicode support, and unquoted variable expansion in uniq /undo.
		// F1: independently cover BOTH vinci-verification uniq/sort glob filters AND vinci-loopbreak cap syntax check.
		for (const globFilterCmd of [
			"npm test | uniq *.log",
			"npm test | uniq -c ?.log",
			"npm test | uniq [ab].log",
			"npm test | sort *",
			"npm test | sort ?.log",
			"npm test | sort [ab].log",
		]) {
			expect(isPipeFilteredDirectVerifier(globFilterCmd), globFilterCmd).toBe(false);
			resetVinciVerificationState();
			const globRepo = createDisposableGitRepo();
			tempDirs.push(globRepo);
			const fGlob = createLoopbreakFixture(globRepo);
			await fGlob.start("Fix bug safely");
			recordVinciVerification("tsc", true, "passed", false, "static", "tsc", false, globRepo);
			for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
				await fGlob.call("edit", { path: `r35-glob-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
			}
			const attempt = (await fGlob.call("bash", { command: globFilterCmd })) as
				| { block?: boolean; vinciActionLimitStop?: unknown }
				| undefined;
			expect(attempt?.block, globFilterCmd).toBe(true);
			expect(attempt?.vinciActionLimitStop, globFilterCmd).toBeDefined();
		}
		{
			const capOnlyGlobCmd = "npm test foo*.test.ts | head -n 5";
			expect(isPipeFilteredDirectVerifier(capOnlyGlobCmd)).toBe(true);
			resetVinciVerificationState();
			const globRepo = createDisposableGitRepo();
			tempDirs.push(globRepo);
			const fGlob = createLoopbreakFixture(globRepo);
			await fGlob.start("Fix bug safely");
			recordVinciVerification("tsc", true, "passed", false, "static", "tsc", false, globRepo);
			for (let i = 1; i <= TURN_CALL_CEILING + 1; i++) {
				await fGlob.call("edit", { path: `r36-cap-glob-${i}.ts`, edits: [{ oldText: "a", newText: "b" }] });
			}
			const capBlocked = (await fGlob.call("bash", { command: capOnlyGlobCmd })) as
				| { block?: boolean; vinciActionLimitStop?: unknown }
				| undefined;
			expect(capBlocked?.block).toBe(true);
			expect(capBlocked?.vinciActionLimitStop).toBeDefined();
		}

		// F2: `source` / `.` (including under `time`/`time -p`/`! time`) never create a replayable latch and cannot clear a failed latch.
		for (const sourceCmd of [
			"source setup.sh && npm test",
			". ./env.sh && npm test",
			"time source setup.sh && npm test",
			"time -p . ./env.sh && npm test",
			"! time source setup.sh && npm test",
		]) {
			expect(chainHasSourcedSegment(sourceCmd), sourceCmd).toBe(true);
			expect(isReplayableChainCommand(sourceCmd), sourceCmd).toBe(false);
			expect(isBenignPreparationSegment(sourceCmd.split("&&")[0].trim()), sourceCmd).toBe(false);
			resetVinciVerificationState();
			const srcRepo = createDisposableGitRepo();
			tempDirs.push(srcRepo);
			const fSrc = createLoopbreakFixture(srcRepo, {
				beforeExtensions: [verification as unknown as (pi: never) => void],
			});
			await fSrc.start("Fix bug safely");
			await fSrc.call("bash", { command: sourceCmd });
			await fSrc.result("bash", { command: sourceCmd }, "Tests: 1 failed, 1 total\n", true);
			expect(getVinciVerificationState().status, sourceCmd).toBe("failed");
			expect(getVinciVerificationState().variant, sourceCmd).toBe("terminal-unverifiable");
			// Retry with sourced script short-circuiting `exit 0` must not clear to passed.
			await fSrc.call("bash", { command: sourceCmd });
			await fSrc.result("bash", { command: sourceCmd }, "Tests: 1 passed, 1 total\n", false);
			expect(getVinciVerificationState().status, `${sourceCmd} retry`).toBe("failed");

			// On a freshly reset session, hydrate a valid failed latch (`npm test`) and prove unconditionally
			// that retrying a sourced chain preserves the `normal` failed latch & partial receipt label.
			resetVinciVerificationState();
			setVinciTaskOutcome(undefined);
			const fHydrated = createLoopbreakFixture(srcRepo, {
				beforeExtensions: [verification as unknown as (pi: never) => void],
			});
			await fHydrated.start("Fix bug safely");
			hydrateVinciVerificationState({
				schemaVersion: VINCI_VERIFICATION_SCHEMA_VERSION,
				variant: "normal",
				status: "failed",
				checkClass: "behavioral",
				command: "npm test",
				commandKey: "npm test",
				requiredCommand: "npm test",
				requiredCommandKey: "npm test",
				requiredSummary: "1 failed",
				summary: "1 failed",
				mutationRevision: 0,
				verifiedRevision: -1,
				recoveryAttempts: 0,
				behavioralEvidenceRequired: false,
				behavioralEvidenceReason: "",
				behavioralVerifiedRevision: -1,
				diffInspectedRevision: -1,
				isReplayable: true,
				commandKeyCanonical: true,
				behavioralAttemptCommand: "npm test",
				behavioralAttemptCommandKey: "npm test",
				behavioralAttemptCommandKeyCanonical: true,
				behavioralAttemptCompleted: true,
			});
			const hydratedBefore = getVinciVerificationState();
			expect(hydratedBefore.variant, `${sourceCmd} hydrated variant before`).toBe("normal");
			if (hydratedBefore.variant !== "normal") throw new Error("expected normal hydratedBefore state");
			expect(hydratedBefore.status, `${sourceCmd} pre-hydrated`).toBe("failed");
			expect(hydratedBefore.requiredCommand, `${sourceCmd} required before`).toBe("npm test");

			await fHydrated.call("bash", { command: sourceCmd });
			await fHydrated.result("bash", { command: sourceCmd }, "Tests: 1 passed, 1 total\n", false);
			const hydratedAfter = getVinciVerificationState();
			expect(hydratedAfter.variant, `${sourceCmd} hydrated variant after`).toBe("normal");
			if (hydratedAfter.variant !== "normal") throw new Error("expected normal hydratedAfter state");
			expect(hydratedAfter.status, `${sourceCmd} hydrated retry moves latch to stale`).toBe("stale");
			expect(getVinciRequiredCheckStatus(hydratedAfter), `${sourceCmd} required check stays failed`).toBe("failed");
			expect(hydratedAfter.requiredCommand, `${sourceCmd} requiredCommand preserved`).toBe("npm test");
			expect(hydratedAfter.requiredCommandKey, `${sourceCmd} requiredCommandKey preserved`).toBe("npm test");
			expect(hydratedAfter.verifiedRevision, `${sourceCmd} verifiedRevision still unverified`).toBe(-1);

			// If a focused check runs alongside the hydrated failed required check, partial receipt label names it.
			recordVinciVerification(
				"npm test -- focused.test.ts",
				true,
				"1 passed",
				false,
				"behavioral",
				"npm test -- focused.test.ts",
			);
			const partialOutcome = buildVinciTaskOutcome({
				taskId: "task-r38-hydrated",
				messages: [],
				changedFiles: ["owner.ts"],
				verification: getVinciVerificationState(),
			});
			expect(partialVerificationLine(partialOutcome)).toBe("Partially verified: required check `npm test` failed");
		}

		// F3: wrapped `builtin command exit 0`, `PATH=... cat`, assignment-only / `export` lookup-env mutation before `&& cat`/`; cat`, and assignment-prefixed cd never falsely credit root owner.ts.
		for (const r35NonCredit of [
			"echo prefetched && builtin exit 0 && cat owner.ts",
			"echo prefetched && builtin command exit 0 && cat owner.ts",
			"echo prefetched && command builtin exit 0 && cat owner.ts",
			"echo prefetched && FOO=1 exit 0 && cat owner.ts",
			"FOO=1 cd sub && cat owner.ts",
			"FOO=1 builtin cd sub && cat owner.ts",
			"PATH=/bin:/usr/bin && cat owner.ts",
			"export PATH=/bin:/usr/bin && cat owner.ts",
			"PATH=/bin:/usr/bin; cat owner.ts",
			"IFS=: && cat owner.ts",
		]) {
			const fWrap = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fWrap.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			const execRes = runRealBash(r35NonCredit);
			expect(execRes.isError, r35NonCredit).toBe(false);
			expect(await fWrap.call("bash", { command: r35NonCredit }), r35NonCredit).toBeUndefined();
			await fWrap.result("bash", { command: r35NonCredit }, execRes.output, execRes.isError);
			expect(pendingVinciSourceOwnershipPaths(), r35NonCredit).toEqual(["owner.ts"]);
		}
		{
			const pathPrefixedCmd = "PATH=/nonexistent:/bin cat owner.ts";
			const fPath = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fPath.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			await fPath.result("bash", { command: pathPrefixedCmd }, "spoofed output\n", false);
			expect(pendingVinciSourceOwnershipPaths(), pathPrefixedCmd).toEqual(["owner.ts"]);
		}

		// F4: lone apostrophe in heredoc #1 body does not mask heredoc #2's ANSI-C unicode delimiter;
		// positive control runs real Bash to verify actual delimiter closure and credits while customShellUsed keeps pending.
		{
			const delim2 = bashSupportsUnicode ? "AEND" : "\\U00000041END";
			const multiHeredoc = `cat <<EOF1\ndon't close quote here\nEOF1\ncat <<$'\\U00000041END'\nhello\n${delim2}\ncat owner.ts`;
			const multiExec = runRealBash(multiHeredoc);
			expect(multiExec.isError).toBe(false);
			expect(multiExec.output).toContain("export const root = true;");
			const fMulti = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fMulti.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			await fMulti.result("bash", { command: multiHeredoc }, multiExec.output, false);
			expect(pendingVinciSourceOwnershipPaths(), `${multiHeredoc} default shell`).toEqual([]);

			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			await fMulti.result("bash", { command: multiHeredoc }, multiExec.output, false, {
				execution: { exitCode: 0, cwd: repo, originalCommand: false, nonOriginalReasons: ["shellPath"] },
			});
			expect(pendingVinciSourceOwnershipPaths(), `${multiHeredoc} customShellUsed`).toEqual(["owner.ts"]);
		}

		// F5: macOS `sed -l -i`, `sed -li`, `sed` w/W/e/`-f` script writes, `sort`/`uniq` glob/output writes, and quoted/unquoted multi-arg expansions mark bashLooksMutating true.
		expect(bashLooksMutating("sed -l -i '' 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -l -i 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -li 's/a/b/' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -n 'w out.txt' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -e 's/a/b/w out.txt' owner.ts")).toBe(true);
		expect(bashLooksMutating("sed -f script.sed owner.ts")).toBe(true);
		expect(bashLooksMutating("sort -o out.txt owner.ts")).toBe(true);
		expect(bashLooksMutating("sort --output=out.txt owner.ts")).toBe(true);
		expect(bashLooksMutating("sort -uo out.txt owner.ts")).toBe(true);
		expect(bashLooksMutating("sort --compress-program=sh owner.ts")).toBe(true);
		expect(bashLooksMutating("sort *")).toBe(true);
		expect(bashLooksMutating(['sort "', "$", '{!FILE_@}"'].join(""))).toBe(true);
		expect(bashLooksMutating("uniq in.txt out.txt")).toBe(true);
		expect(bashLooksMutating("uniq - out.txt")).toBe(true);
		expect(bashLooksMutating("uniq *.txt")).toBe(true);
		expect(bashLooksMutating("uniq $FILES")).toBe(true);
		expect(bashLooksMutating(["uniq ", "$", "{FILES}"].join(""))).toBe(true);
		expect(bashLooksMutating(['uniq "', "$", '{!FILE_@}"'].join(""))).toBe(true);
		expect(bashLooksMutating('uniq "$@"')).toBe(true);
		expect(bashLooksMutating(['uniq "', "$", '{FILES[@]}"'].join(""))).toBe(true);
		expect(bashLooksMutating(['uniq "', "$", '{!FILES[@]}"'].join(""))).toBe(true);
		expect(bashLooksMutating('uniq "$FILES"')).toBe(false);
		// Positive read-only controls for sort/uniq/sed.
		expect(bashLooksMutating("sed -l '1p' owner.ts")).toBe(false);
		expect(bashLooksMutating("sort -u owner.ts")).toBe(false);
		expect(bashLooksMutating("uniq -c owner.ts")).toBe(false);
		expect(bashLooksMutating("uniq '*.txt'")).toBe(false);

		// R38 F1: sort with double-quoted runtime expansion before `--` counts as potentially mutating, while `sort -- "$FILE"` stays read-only.
		expect(bashLooksMutating('sort "$FLAG" owner.ts')).toBe(true);
		expect(bashLooksMutating('sort "$OUT"')).toBe(true);
		expect(bashLooksMutating('sort -- "$FILE"')).toBe(false);

		// R38 F2 + R40 F2: backslash-newline continuations, array case/transform modifiers, and Bash 5.3 brace command substitutions inside double quotes stay mutating (while scalar `${FILE}` after `--` stays read-only).
		expect(bashLooksMutating('uniq "$\\\n@"')).toBe(true);
		expect(bashLooksMutating('uniq "$\\\n(echo a)"')).toBe(true);
		expect(bashLooksMutating('uniq "$\\\n{\\\nFILES[@]\\\n}"')).toBe(true);
		expect(bashLooksMutating('uniq "$\\\\\n(literal)"')).toBe(false);
		expect(bashLooksMutating(['uniq "', "$", '{FILES[@]^}"'].join(""))).toBe(true);
		expect(bashLooksMutating(['uniq "', "$", '{FILES[@],}"'].join(""))).toBe(true);
		expect(bashLooksMutating(['uniq "', "$", '{FILES[@]@Q}"'].join(""))).toBe(true);
		expect(bashLooksMutating(['sort -- "', "$", '{FILES[@]^}"'].join(""))).toBe(true);
		expect(bashLooksMutating(['sort -t "', "$", '{FILES[@],}" owner.ts'].join(""))).toBe(true);
		expect(bashLooksMutating(['sort -- "', "$", '{ echo out.txt; }"', ""].join(""))).toBe(true);
		expect(bashLooksMutating(['sort -- "', "$", '{|echo out.txt;}"'].join(""))).toBe(true);
		expect(bashLooksMutating(['sort -- "', "$\\\n{\\\n echo out.txt; }", '"'].join(""))).toBe(true);
		expect(bashLooksMutating(['sort -- "', "$", '{X:-$(touch x)}"'].join(""))).toBe(true);
		expect(bashLooksMutating(['sort -- "', "$", "{X:-", "$", '{ touch x; }}"'].join(""))).toBe(true);
		expect(bashLooksMutating(['sort -- "', "$", '{FILE}"'].join(""))).toBe(false);

		// R40 F3: probe shell agrees with execution PATH bash when /bin/bash is absent, ignores bare PATH `sh`, and drives end-to-end heredoc attribution.
		const shOnlyDir = mkdtempSync(join(tmpdir(), "r40-probe-sh-only-"));
		tempDirs.push(shOnlyDir);
		const poisonedSh = join(shOnlyDir, "sh");
		writeFileSync(poisonedSh, "#!/bin/sh\necho A\n", "utf8");
		chmodSync(poisonedSh, 0o755);
		expect(resolveDefaultProbeShell(["/nonexistent/bash"], "/bin/sh", shOnlyDir)).toBe("/bin/sh");

		const nonUnicodeBashDir = mkdtempSync(join(tmpdir(), "r40-non-unicode-bash-"));
		tempDirs.push(nonUnicodeBashDir);
		const fakeBash = join(nonUnicodeBashDir, "bash");
		writeFileSync(fakeBash, '#!/bin/sh\nexec /bin/sh "$@"\n', "utf8");
		chmodSync(fakeBash, 0o755);
		expect(resolveDefaultProbeShell(["/nonexistent/bash"], "/bin/sh", nonUnicodeBashDir)).toBe(fakeBash);

		const unicodeHeredocCmd = ["cat <<$'\\U00000041END'", "not closed in dash/sh", "AEND", "cat owner.ts"].join("\n");
		try {
			setDefaultProbeBashPathsForTests(["/nonexistent/bash"]);
			resetAnsiCUnicodeProbeCacheForTests();
			vi.stubEnv("PATH", `${nonUnicodeBashDir}:/usr/bin:/bin`);
			const fProbeNonUnicode = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fProbeNonUnicode.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			// Under /bin/sh or non-unicode `bash` on PATH, `$'\U00000041END'` does not close at `AEND`, so `cat owner.ts` stays in heredoc.
			await fProbeNonUnicode.result(
				"bash",
				{ command: unicodeHeredocCmd },
				"not closed in dash/sh\nexport const root = true;\n",
				false,
			);
			expect(pendingVinciSourceOwnershipPaths()).toEqual(["owner.ts"]);

			// Unicode-capable `bash` on PATH decodes `$'\U00000041END'` -> `AEND`, closes at `AEND`, and credits `owner.ts`.
			const realBashDir = mkdtempSync(join(tmpdir(), "r40-real-bash-"));
			tempDirs.push(realBashDir);
			const realBashLink = join(realBashDir, "bash");
			const unicodeBash = ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash"].find(
				(p) => {
					if (!existsSync(p)) return false;
					try {
						return (
							execFileSync(p, ["--noprofile", "--norc", "-c", "printf '%s' $'\\u0041'"], {
								encoding: "utf8",
							}) === "A"
						);
					} catch {
						return false;
					}
				},
			);
			if (unicodeBash) {
				symlinkSync(unicodeBash, realBashLink);
			} else {
				// macOS /bin/bash is 3.2 (no \u/\U ANSI-C support); exercise PATH `bash` resolution with a standalone probe binary.
				writeFileSync(realBashLink, "#!/bin/sh\nprintf 'A'\n", "utf8");
				chmodSync(realBashLink, 0o755);
			}
			resetAnsiCUnicodeProbeCacheForTests();
			vi.stubEnv("PATH", `${realBashDir}:/usr/bin:/bin`);
			const fProbeRealUnicode = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fProbeRealUnicode.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			await fProbeRealUnicode.result(
				"bash",
				{ command: unicodeHeredocCmd },
				"not closed in dash/sh\nexport const root = true;\n",
				false,
			);
			expect(pendingVinciSourceOwnershipPaths()).toEqual([]);
		} finally {
			setDefaultProbeBashPathsForTests(undefined);
			resetAnsiCUnicodeProbeCacheForTests();
			vi.unstubAllEnvs();
		}

		// R38 F4 + R40 F1: compound commands and brace groups exporting lookup env vars block false ownership credit.
		for (const r38CompoundCmd of [
			'export PATH="$DIR:$PATH"; if true; then cat owner.ts; fi',
			"if export PATH=/tmp:$PATH; then cat owner.ts; fi",
			"if true; then export PATH=/tmp:$PATH; cat owner.ts; fi",
			"{ export PATH=/tmp:$PATH; } && cat owner.ts",
			"{ builtin export PATH=/tmp:$PATH; } && cat owner.ts",
			"{ command builtin export PATH=/tmp:$PATH; } && cat owner.ts",
			"{ builtin export PATH=/tmp:$PATH; cat owner.ts; }",
			"{ export PATH=/tmp:$PATH; cat owner.ts; }",
			"{ echo ok; export PATH=/tmp:$PATH; cat owner.ts; }",
			"{ echo ok; builtin builtin builtin builtin export PATH=/tmp:$PATH; cat owner.ts; }",
			"{ builtin 'export' PATH=/tmp:$PATH; cat owner.ts; }",
			'{ builtin "ex""port" PATH=/tmp:$PATH; cat owner.ts; }',
			"{ builtin \\export PATH=/tmp:$PATH; cat owner.ts; }",
			"if true; then { export PATH=/tmp:$PATH; }; fi; cat owner.ts",
			"if true; then { export PATH=/tmp:$PATH; cat owner.ts; }; fi",
		]) {
			const fComp = createLoopbreakFixture(repo, {
				beforeExtensions: [scope as unknown as (pi: never) => void],
				extraCtx: { hasUI: false },
			});
			await fComp.start("Fix bug safely");
			resetVinciSourceOwnership();
			addVinciSourceOwnershipCandidates(["owner.ts"]);
			await fComp.result("bash", { command: r38CompoundCmd }, "export const root = true;\n", false);
			expect(pendingVinciSourceOwnershipPaths(), r38CompoundCmd).toEqual(["owner.ts"]);
		}

		// R41 F2: bashLooksMutating collapses unescaped line continuations and flags READ_ONLY_BASH builtins with shell-context args.
		expect(bashLooksMutating(['printf "%s\\n" "', "$", '{FILE}"'].join(""))).toBe(false);
		expect(bashLooksMutating(['printf "%s\\n" "', "$\\\\\n", '(literal)"'].join(""))).toBe(false);
		expect(bashLooksMutating(['printf "%s\\n" "', "$", '{ echo x; }"'].join(""))).toBe(true);
		expect(bashLooksMutating(['printf "%s\\n" "', "$\\\n{\\\n echo x; }", '"'].join(""))).toBe(true);
		expect(bashLooksMutating(['printf "%s\\n" "', "$\\\n(touch x)", '"'].join(""))).toBe(true);
		expect(bashLooksMutating(['echo "', "$", '{X:-$(touch x)}"'].join(""))).toBe(true);

		// R41 F3: when /bin/bash is absent and PATH has `bash` without `which`, both resolveDefaultProbeShell and getShellConfig find `bash`.
		const bashWithoutWhichDir = mkdtempSync(join(tmpdir(), "r41-bash-no-which-"));
		tempDirs.push(bashWithoutWhichDir);
		const pathOnlyBash = join(bashWithoutWhichDir, "bash");
		writeFileSync(pathOnlyBash, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(pathOnlyBash, 0o755);
		try {
			setDefaultProbeBashPathsForTests(["/nonexistent/bash"]);
			setUnixDefaultBashPathForTests("/nonexistent/bash");
			vi.stubEnv("PATH", bashWithoutWhichDir);
			expect(resolveDefaultProbeShell(["/nonexistent/bash"], "/bin/sh", bashWithoutWhichDir)).toBe(pathOnlyBash);
			if (process.platform !== "win32") {
				expect(getShellConfig().shell).toBe(pathOnlyBash);
			}
			// R42 F3: relative `.` on PATH resolves to absolute executable path rather than bare `bash`.
			const prevCwd = process.cwd();
			try {
				process.chdir(bashWithoutWhichDir);
				vi.stubEnv("PATH", ".");
				expect(resolveDefaultProbeShell(["/nonexistent/bash"], "/bin/sh", ".")).toBe(realpathSync(pathOnlyBash));
				if (process.platform !== "win32") {
					expect(getShellConfig().shell).toBe(realpathSync(pathOnlyBash));
				}
			} finally {
				process.chdir(prevCwd);
			}
		} finally {
			setDefaultProbeBashPathsForTests(undefined);
			setUnixDefaultBashPathForTests(undefined);
			vi.unstubAllEnvs();
		}
	});
});
