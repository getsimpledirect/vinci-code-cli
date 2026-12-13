// Issue #342 symptom 1 (CLI-109 B1): read-only allowlist, failed-read block, real failure category.
// Issue #342 symptom 2 (CLI-109 B2): pacing refusals name their Blocker and Next step; read-only requests skip pacing.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearVinciAutomationStop } from "../../../../../vinci/extensions/lib/control.ts";
import { clearVinciHardStop } from "../../../../../vinci/extensions/lib/hard-stop.ts";
import {
	addVinciSourceOwnershipCandidates,
	resetVinciSourceOwnership,
} from "../../../../../vinci/extensions/lib/source-ownership-state.ts";
import {
	recordVinciMutation,
	recordVinciVerification,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import loopbreak, { isReadOnlyShellCommand } from "../../../../../vinci/extensions/vinci-loopbreak.ts";
import renderExtension from "../../../../../vinci/extensions/vinci-render.ts";
import type { ToolDefinition } from "../../../src/core/extensions/types.ts";
import { createBashTool } from "../../../src/core/tools/bash.ts";
import { vinciBlockCategory } from "../../../src/core/vinci-block-category.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.ts";

const stripAnsi = (text: string) => text.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "");
const tempDirs: string[] = [];

function createRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vinci-342-b1-"))); // git reports the real path
	tempDirs.push(dir);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	mkdirSync(join(dir, "pkg", "src"), { recursive: true });
	writeFileSync(join(dir, "pkg", "src", "app.mjs"), "// no changes needed\nexport const x = 1;\n", "utf8");
	git("add", "pkg/src/app.mjs");
	git("commit", "-m", "initial");
	return dir;
}

function createLoopbreakFixture(cwd: string) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const branch: Array<{ type: string; message: { role: string; content: Array<{ type: string; text: string }> } }> =
		[];
	const controls: string[] = [];
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd,
		sessionManager: { getSessionId: () => "session-342-b1", getBranch: () => branch },
		ui: { notify() {} },
		abort() {},
	};
	loopbreak({
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			if (!handlers[name]) handlers[name] = [];
			handlers[name].push(fn);
		},
		sendMessage(message: { customType: string }) {
			controls.push(message.customType);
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
		controls,
		async start(text: string) {
			branch.push({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
			await emit("input", { text, source: "interactive" });
			await emit("agent_start", {});
		},
		async call(toolName: string, input: unknown) {
			return (await emit("tool_call", { toolName, input })) as { block?: boolean; reason?: string } | undefined;
		},
		result(toolName: string, input: unknown, text: string, isError: boolean) {
			return emit("tool_result", { toolName, input, content: [{ type: "text", text }], details: {}, isError });
		},
	};
}

describe("Issue #342 B1: read-only allowlist and failed-read block", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		clearVinciHardStop("session-342-b1");
		resetVinciSourceOwnership();
		resetVinciVerificationState();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("allowlist: each allowed plain form is read-only; compounds, writers and untracked reads are not", () => {
		const repo = createRepo();
		for (const command of [
			"git status",
			"git log --oneline -5",
			"git diff -- pkg/src/app.mjs",
			"git show HEAD",
			"git rev-parse HEAD",
			"ls -la pkg",
			"pwd",
			"cat pkg/src/app.mjs",
			"head -20 pkg/src/app.mjs",
			"tail -n 5 pkg/src/app.mjs",
			"wc -l pkg/src/app.mjs",
			// && chains whose every part is an allowed plain command.
			"git status && git diff",
			"cat pkg/src/app.mjs && head -5 pkg/src/app.mjs",
			"git status && git log --grep 'a && b'",
		]) {
			expect(isReadOnlyShellCommand(command, repo), command).toBe(true);
		}
		for (const command of [
			"git status && echo done",
			"git status && rm x",
			"cd pkg && sed -n 1p src/app.mjs",
			"git status &&",
			"&& ls",
			"git status && && ls",
			"git status &&& ls",
			"git status && cat untracked.txt",
			"git status || true",
			"git status; ls",
			"git log | head",
			"git status > status.txt",
			"cat < pkg/src/app.mjs",
			"cat $(git ls-files)",
			"cat `git ls-files`",
			"(git status)",
			"cd pkg && ls",
			"ls &",
			"git status\nls",
			"echo hi",
			"git diff --output=out.txt",
			"git diff --ext-diff",
			"git log -p --textconv",
			"git show --output out.txt HEAD",
			"git -c core.pager=sh status",
			"git commit -m x",
			"cat untracked.txt",
			"tail -f pkg/src/app.mjs",
			// Not read-only on main either: B1 does not widen the set (read-only calls skip post-mutation pacing).
			"grep -rn x pkg",
			"rg x pkg",
			"find pkg -name '*.mjs'",
			"sed -n '1,20p' pkg/src/app.mjs",
			"node -e 'console.log(1)'",
		]) {
			expect(isReadOnlyShellCommand(command, repo), command).toBe(false);
		}
	});

	it("(1d) blocks an unchanged repeated failed read even when an earlier call with the same command succeeded", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createRepo();
		const f = createLoopbreakFixture(repo);
		await f.start("Inspect git status and update file");
		const statusCmd = { command: "git status --porcelain" };
		expect(await f.call("bash", statusCmd)).toBeUndefined();
		await f.result("bash", statusCmd, " M pkg/src/app.mjs", false);
		expect(await f.call("bash", statusCmd)).toBeUndefined();
		await f.result("bash", statusCmd, "fatal: not a git repository\n\nCommand exited with code 128", true);
		expect((await f.call("bash", statusCmd))?.block).toBe(true);

		// Positive control: after a real edit succeeds, git status is allowed again.
		const editInput = { path: "pkg/src/app.mjs", edits: [{ oldText: "x = 1", newText: "x = 2" }] };
		expect(await f.call("edit", editInput)).toBeUndefined();
		await f.result("edit", editInput, "Updated pkg/src/app.mjs", false);
		expect(await f.call("bash", statusCmd)).toBeUndefined();
	});

	it("(2o) keeps the failed-read latch across other successful read-only commands; a non-read-only success clears it", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createRepo();
		const f = createLoopbreakFixture(repo);
		await f.start("Read files and check git status");
		const failingCat = { command: "cat pkg/src/app.mjs --nonexistent" };
		expect(await f.call("bash", failingCat)).toBeUndefined();
		await f.result("bash", failingCat, "cat: --nonexistent: No such file or directory", true);
		for (const command of ["git status", "git log --oneline -1"]) {
			expect(await f.call("bash", { command })).toBeUndefined();
			await f.result("bash", { command }, "nothing to commit", false);
		}
		expect((await f.call("bash", failingCat))?.block).toBe(true);

		// A successful non-read-only bash command may have changed the world: the latch is cleared.
		await f.start("Read files again");
		expect(await f.call("bash", failingCat)).toBeUndefined();
		await f.result("bash", failingCat, "cat: --nonexistent: No such file or directory", true);
		const build = { command: "node -e 'process.exit(0)'" };
		await f.call("bash", build);
		await f.result("bash", build, "", false);
		expect(await f.call("bash", failingCat)).toBeUndefined();
	});

	it("(G9) a success of the same read clears its failed-read latch", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createLoopbreakFixture(createRepo());
		await f.start("Check git status");
		const status = { command: "git status" };
		// Two identical calls in one assistant message: both pass tool_call before either result lands.
		expect(await f.call("bash", status)).toBeUndefined();
		expect(await f.call("bash", status)).toBeUndefined();
		await f.result("bash", status, "fatal: Unable to create '.git/index.lock': File exists.", true);
		await f.result("bash", status, "On branch main\nnothing to commit", false);
		// The later success of the same key cleared the latch, so the next call is not a failed-read repeat.
		expect(await f.call("bash", status)).toBeUndefined();

		// Control: without the same-key success, the latch blocks the next call.
		await f.start("Check git status again");
		expect(await f.call("bash", status)).toBeUndefined();
		await f.result("bash", status, "fatal: Unable to create '.git/index.lock': File exists.", true);
		expect((await f.call("bash", status))?.block).toBe(true);
	});

	it("(r10-F4) successful read-only shell output containing 'no changes' does not latch failed-read guard", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createRepo();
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

		// Negative control: an actual failing read-only shell command still latches immediately.
		const failingCat = { command: "cat pkg/src/app.mjs --missing" };
		expect(await f.call("bash", failingCat)).toBeUndefined();
		await f.result("bash", failingCat, "cat: --missing: No such file or directory", true);
		expect((await f.call("bash", failingCat))?.block).toBe(true);
	});

	it("(1a-ctx) a render without a context does not throw, collapsed or expanded", () => {
		vi.stubEnv("VINCI_CODE", "1");
		initTheme("dark");
		let lsRenderer: ToolDefinition["renderResult"];
		renderExtension({
			registerTool(def: ToolDefinition) {
				if (def.name === "ls") lsRenderer = def.renderResult;
			},
			on() {},
		} as never);
		const result = { content: [{ type: "text", text: "a.txt\nb.txt" }], details: {} } as never;
		for (const expanded of [false, true]) {
			const rendered = lsRenderer!(result, { expanded, isPartial: false }, theme, undefined as never);
			expect(stripAnsi(rendered.render(120).join("\n"))).toContain(expanded ? "a.txt" : "2 items");
		}
	});

	it("(1a) displays the real failure category for a failed bash call in collapsed and expanded views", () => {
		vi.stubEnv("VINCI_CODE", "1");
		initTheme("dark");
		let bashRenderer: ToolDefinition["renderResult"];
		renderExtension({
			registerTool(def: ToolDefinition) {
				if (def.name === "bash") bashRenderer = def.renderResult;
			},
			on() {},
		} as never);
		expect(bashRenderer).toBeDefined();
		const collapsed = (text: string, details: unknown = {}) =>
			stripAnsi(
				(
					bashRenderer!(
						{ content: [{ type: "text", text }], details } as never,
						{ expanded: false, isPartial: false },
						theme,
						{ isError: true, expanded: false } as never,
					)?.render(120) ?? []
				).join("\n"),
			);
		expect(
			collapsed(
				"fatal: not a git repository (or any of the parent directories): .git\n\nCommand exited with code 128",
			),
		).toContain("didn't work (not a git repository) · ctrl+o to see why");
		expect(collapsed("sandbox-exec: sandbox_apply: Operation not permitted", { sandboxDenied: true })).toMatch(
			/sandbox denied/,
		);
		expect(collapsed("boom\n\nCommand exited with code 2")).toContain("(exit code 2)");
		for (const [text, category] of [
			["ls: /root: Permission denied\n\nCommand exited with code 1", "permission denied"],
			["bash: foo: command not found\n\nCommand exited with code 127", "command not found"],
			["Command timed out after 120 seconds", "timed out"],
			["Command aborted", "aborted"],
		]) {
			expect(collapsed(text)).toContain(`didn't work (${category}) · ctrl+o to see why`);
		}
		expect(collapsed("something odd")).toContain("didn't work · ctrl+o to see why");

		// Expanded: a missing lastComponent renders natively; a foreign one (our collapsed Text) is never reused.
		const expandedRender = (lastComponent: unknown) =>
			bashRenderer!(
				{ content: [{ type: "text", text: "expanded-output-line" }], details: {} } as never,
				{ expanded: true, isPartial: false },
				theme,
				{ isError: false, expanded: true, args: { command: "ls" }, state: {}, lastComponent } as never,
			);
		expect(stripAnsi(expandedRender(undefined).render(120).join("\n"))).toContain("expanded-output-line");
		const foreign = new Text("collapsed-summary", 0, 0);
		const fresh = expandedRender(foreign);
		expect(fresh).not.toBe(foreign);
		expect(stripAnsi(fresh.render(120).join("\n"))).toContain("expanded-output-line");
		expect(stripAnsi(fresh.render(120).join("\n"))).not.toContain("collapsed-summary");

		const comp = new ToolExecutionComponent(
			"bash",
			"call-status-repeat",
			{ command: "git status --porcelain" },
			{},
			{
				name: "bash",
				label: "bash",
				description: "bash",
				parameters: createBashTool(process.cwd()).parameters,
				execute: async () => ({ content: [], details: {} }),
				renderResult: bashRenderer,
			},
			{ requestRender() {} } as never,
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
		expect(stripAnsi(comp.render(120).join("\n"))).toContain("didn't work (repeat detector)");
		// ctrl+o renders Pi's native bash result (the ToolDefinition renderer), not a blank line.
		comp.setExpanded(true);
		const expanded = stripAnsi(comp.render(120).join("\n"));
		expect(expanded).toContain("Vinci paused this action before it ran. (repeat detector)");
	});
});

describe("Issue #342 B2: pacing refusals explain themselves", () => {
	const readOnlyPrompt =
		"This is a read-only verification request: you must not edit, write, stage, commit, restore, or remove any project file. Inspect and verify.";

	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		clearVinciHardStop("session-342-b1");
		resetVinciSourceOwnership();
		resetVinciVerificationState();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("(2a & 2c) a compound read past the pre-mutation runway is refused, and the refusal names Blocker and Next", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createLoopbreakFixture(createRepo());
		await f.start("Inspect pkg/src/app.mjs and fix it");
		for (let i = 0; i < 10; i++) expect(await f.call("bash", { command: `probe-step-${i}` })).toBeUndefined();
		// `cd … &&` is not read-only (B1), so it takes the ordinary pacing path and is refused.
		const compound = await f.call("bash", { command: "cd pkg && sed -n '1,10p' src/app.mjs" });
		expect(compound?.block).toBe(true);
		expect(compound?.reason).toContain(
			"Vinci reserved the remaining actions for implementation or an answer. Blocker: many look-ups and no change to the project yet",
		);
		expect(compound?.reason).toMatch(/Next: apply a targeted edit\/write/);

		addVinciSourceOwnershipCandidates(["pkg/src/owner.mjs"]);
		const pending = await f.call("bash", { command: "node -e 'console.log(1)'" });
		expect(pending?.block).toBe(true);
		expect(pending?.reason).toContain(
			"Blocker: the files that define this code have not been read yet (pkg/src/owner.mjs)",
		);
		expect(pending?.reason).toContain("Next: read those owning source files");
		for (const reason of [compound?.reason, pending?.reason])
			expect(vinciBlockCategory(reason ?? "")).toBe("reserved actions");
	});

	it("(2d) a request that forbids edits gets no implementation pacing; an ordinary request does", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createRepo();
		const readOnly = createLoopbreakFixture(repo);
		await readOnly.start(readOnlyPrompt);
		for (let i = 0; i < 12; i++) expect(await readOnly.call("bash", { command: `probe-${i}` })).toBeUndefined();
		expect(readOnly.controls).not.toContain("vinci-source-ownership");

		// Positive control: the same calls under an ordinary request reach the reservation.
		const ordinary = createLoopbreakFixture(repo);
		await ordinary.start("Inspect and fix pkg/src/app.mjs");
		const results = [];
		for (let i = 0; i < 12; i++) results.push(await ordinary.call("bash", { command: `probe-${i}` }));
		expect(ordinary.controls).toContain("vinci-source-ownership");
		expect(results[10]?.reason).toMatch(
			/^Vinci reserved the remaining actions for implementation or an answer\. Blocker:/,
		);
	});

	it("(2p) a bare continue keeps the read-only request until a new edit ask arrives", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createLoopbreakFixture(createRepo());
		await f.start(readOnlyPrompt);
		await f.start("continue");
		for (let i = 0; i < 12; i++) expect(await f.call("bash", { command: `ro-cont-${i}` })).toBeUndefined();
		expect(f.controls).not.toContain("vinci-source-ownership");

		await f.start("Fix pkg/src/app.mjs now");
		for (let i = 0; i < 12; i++) await f.call("bash", { command: `impl-${i}` });
		expect(f.controls).toContain("vinci-source-ownership");
	});

	it("(2p-b) an affirmed continue or 'finish it' after a read-only request is a new request and gets pacing", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createRepo();
		for (const reply of [
			"sure, continue",
			"ok, finish it",
			"finish",
			"yes continue",
			"yes, go on",
			"proceed",
			"Proceed!",
		]) {
			const f = createLoopbreakFixture(repo);
			await f.start(readOnlyPrompt);
			await f.start(reply);
			const results = [];
			for (let i = 0; i < 12; i++) results.push(await f.call("bash", { command: `after-${i}` }));
			expect(f.controls, reply).toContain("vinci-source-ownership");
			expect(results[10]?.reason, reply).toMatch(
				/^Vinci reserved the remaining actions for implementation or an answer\. Blocker:/,
			);
		}
		// Bare forms still resume the read-only request.
		for (const reply of ["keep going.", "Go on!", " resume "]) {
			const f = createLoopbreakFixture(repo);
			await f.start(readOnlyPrompt);
			await f.start(reply);
			for (let i = 0; i < 12; i++) expect(await f.call("bash", { command: `bare-${i}` }), reply).toBeUndefined();
		}
	});

	it("(2p-c) 'do not change anything, just look' then 'yes, go on' paces as an ordinary request", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createLoopbreakFixture(createRepo());
		await f.start("do not change anything, just look");
		await f.start("yes, go on");
		const results = [];
		for (let i = 0; i < 12; i++) results.push(await f.call("bash", { command: `look-${i}` }));
		expect(f.controls).toContain("vinci-source-ownership");
		expect(results[10]?.reason).toContain("Blocker: many look-ups and no change to the project yet");
	});

	it("(2g-b) with no pending check the post-mutation refusal keeps the plain final-answer option", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createLoopbreakFixture(createRepo());
		await f.start("Fix pkg/src/app.mjs");
		const edit = { path: "pkg/src/app.mjs", edits: [{ oldText: "x = 1", newText: "x = 2" }] };
		expect(await f.call("edit", edit)).toBeUndefined();
		await f.result("edit", edit, "Updated pkg/src/app.mjs", false);
		for (let i = 1; i <= 3; i++)
			expect(await f.call("bash", { command: `node -e "console.log(${i})"` })).toBeUndefined();
		expect((await f.call("bash", { command: `node -e "console.log(4)"` }))?.reason).toBe(
			"Vinci reserved the remaining actions for verification or the final answer. Blocker: many look-ups since the last change. Next: run the narrowest focused check directly or give your final answer.",
		);
	});

	it("(2g) the post-mutation refusal names the failed check and rerun_check", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createLoopbreakFixture(createRepo());
		await f.start("Fix pkg/src/app.mjs");
		const edit = { path: "pkg/src/app.mjs", edits: [{ oldText: "x = 1", newText: "x = 2" }] };
		expect(await f.call("edit", edit)).toBeUndefined();
		await f.result("edit", edit, "Updated pkg/src/app.mjs", false);
		recordVinciMutation();
		recordVinciVerification("node --test test/focused.test.mjs", false, "1 failed", true, "behavioral");
		for (let i = 1; i <= 3; i++)
			expect(await f.call("bash", { command: `node -e "console.log(${i})"` })).toBeUndefined();
		const fourth = await f.call("bash", { command: `node -e "console.log(4)"` });
		expect(fourth?.block).toBe(true);
		expect(fourth?.reason).toBe(
			"Vinci reserved the remaining actions for verification or the final answer. Blocker: required check `node --test test/focused.test.mjs` failed. Next: call `rerun_check` or run `node --test test/focused.test.mjs` directly, or give a final answer that says this check has not passed.",
		);
		expect(f.controls).toContain("vinci-post-mutation-runway");
		// The shared category table still files the new wording under "reserved actions".
		expect(vinciBlockCategory(fourth?.reason ?? "")).toBe("reserved actions");
	});

	it("(2g-c) a long multi-line check is shown on one line, without backticks, cut to 80 characters", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createLoopbreakFixture(createRepo());
		await f.start("Fix pkg/src/app.mjs");
		const edit = { path: "pkg/src/app.mjs", edits: [{ oldText: "x = 1", newText: "x = 2" }] };
		expect(await f.call("edit", edit)).toBeUndefined();
		await f.result("edit", edit, "Updated pkg/src/app.mjs", false);
		recordVinciMutation();
		const longCheck = `node --test \`echo test\`/focused.test.mjs\n  --test-name-pattern "${"x".repeat(120)}"`;
		recordVinciVerification(longCheck, false, "1 failed", true, "behavioral");
		for (let i = 1; i <= 3; i++) await f.call("bash", { command: `node -e "console.log(${i})"` });
		const reason = (await f.call("bash", { command: `node -e "console.log(4)"` }))?.reason ?? "";
		const shown = /required check `([^`]*)` failed/.exec(reason)?.[1] ?? "";
		expect(shown.startsWith("node --test echo test /focused.test.mjs --test-name-pattern")).toBe(true);
		expect(shown.endsWith("…")).toBe(true);
		expect(shown.length).toBeLessThanOrEqual(80);
		expect(reason).not.toContain("\n");
		expect(reason).toContain(`run \`${shown}\` directly`);
	});
});
