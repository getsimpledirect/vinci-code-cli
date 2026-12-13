// Issue #342 symptom 1 (CLI-109 B1): read-only allowlist, failed-read block, real failure category.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearVinciAutomationStop } from "../../../../../vinci/extensions/lib/control.ts";
import { clearVinciHardStop } from "../../../../../vinci/extensions/lib/hard-stop.ts";
import loopbreak, { isReadOnlyShellCommand } from "../../../../../vinci/extensions/vinci-loopbreak.ts";
import renderExtension from "../../../../../vinci/extensions/vinci-render.ts";
import type { ToolDefinition } from "../../../src/core/extensions/types.ts";
import { createBashTool } from "../../../src/core/tools/bash.ts";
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
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd,
		sessionManager: { getSessionId: () => "session-342-b1", getBranch: () => [] },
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
	const emit = async (name: string, event: unknown) => {
		let last: unknown;
		for (const fn of handlers[name] ?? []) {
			const res = await fn(event, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};
	return {
		async start(text: string) {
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
			"sed -n '1,20p' pkg/src/app.mjs",
			"sed -n '$p' pkg/src/app.mjs",
			"grep -rn 'a|b' pkg",
			'rg "export (const|function)" pkg',
			"find pkg -name '*.mjs'",
			"rg -n --pre-glob '*.pdf' x pkg",
			// && chains whose every part is an allowed plain command.
			"git status && git diff",
			"cat pkg/src/app.mjs && head -5 pkg/src/app.mjs",
			"git status && grep -n 'a && b' pkg/src/app.mjs",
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
			'grep "$HOME" pkg',
			"git diff --output=out.txt",
			"git -c core.pager=sh status",
			"git commit -m x",
			"cat untracked.txt",
			"tail -f pkg/src/app.mjs",
			"sed -n '1w out' pkg/src/app.mjs",
			"sed -i 's/a/b/' pkg/src/app.mjs",
			"rg --pre ./script x",
			"rg --pre=./script x",
			"rg --hostname-bin ./script x",
			"rg --hostname-bin=./script x",
			"rg -z x",
			"rg --search-zip x",
			"rg -nz x",
			"find . -delete",
			"find . -exec rm {} +",
			"find . -fprint out",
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
