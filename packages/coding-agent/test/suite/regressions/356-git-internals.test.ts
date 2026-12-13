// CLI-114 (#356 follow-up): a direct write to git's internal files is a question the user sees; a
// refusal leaves no other way to the same effect; everyday git asks nothing new.
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetVinciDeclinedActions, vinciDeclinedActions } from "../../../../../vinci/extensions/lib/control.ts";
import { gitInternalsWrite } from "../../../../../vinci/extensions/lib/git-internals.ts";
import character from "../../../../../vinci/extensions/vinci-character.ts";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";
import scope from "../../../../../vinci/extensions/vinci-scope.ts";

const SENSITIVE = "Vinci — confirm a sensitive change";
const tempDirs: string[] = [];

function corruptIndexRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vinci-114-")));
	tempDirs.push(dir);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	writeFileSync(join(dir, "app.js"), "export const a = 1;\n", "utf8");
	git("add", "app.js");
	git("commit", "-qm", "init");
	writeFileSync(join(dir, "app.js"), "export const a = 2;\n", "utf8");
	writeFileSync(join(dir, ".git", "index"), Buffer.alloc(40, 7));
	return dir;
}

type Part = { type: string; text?: string };

/** `answer` picks from the offered options; every prompt title is recorded. */
function createFixture(extensions: Array<(api: never) => void>, answer: (options: string[]) => string | undefined) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const branch: Array<{ type: string; message?: { role: string; content: Part[] } }> = [];
	const sent: Array<{ customType: string; content: string }> = [];
	const prompts: string[] = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: corruptIndexRepo(),
		sessionManager: { getSessionId: () => "session-114", getBranch: () => branch },
		ui: {
			notify() {},
			setWidget() {},
			setWorkingMessage() {},
			setWorkingIndicator() {},
			select: async (title: string, options: string[]) => {
				prompts.push(title.split("\n")[0] ?? "");
				return answer(options);
			},
			confirm: async () => false,
		},
		hasPendingMessages: () => false,
		abort() {},
	};
	const api = {
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			if (!handlers[name]) handlers[name] = [];
			handlers[name].push(fn);
		},
		sendMessage(message: { customType: string; content: string }) {
			sent.push({ customType: message.customType, content: String(message.content) });
		},
		registerCommand() {},
		registerTool() {},
		registerShortcut() {},
		registerFlag() {},
		getFlag() {},
		appendEntry() {},
		async exec() {
			return { code: 1, stdout: "", stderr: "" };
		},
	};
	for (const extension of extensions) extension(api as never);
	const emit = async (name: string, event: unknown) => {
		let last: unknown;
		for (const fn of handlers[name] ?? []) {
			const res = await fn(event, ctx);
			if (res !== undefined) last = res;
			// As the runner does: the first tool_call block ends the chain.
			if (name === "tool_call" && (res as { block?: boolean } | undefined)?.block) return res;
		}
		return last;
	};
	return {
		ctx,
		sent,
		prompts,
		async type(text: string) {
			branch.push({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
			await emit("input", { text, source: "interactive" });
			await emit("agent_start", {});
		},
		async bash(command: string) {
			prompts.length = 0;
			return (await emit("tool_call", { toolName: "bash", toolCallId: `c${Math.random()}`, input: { command } })) as
				| { block?: boolean; reason?: string }
				| undefined;
		},
		async answer(text: string) {
			const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
			await emit("message_end", { message });
			await emit("turn_end", {});
		},
	};
}

const NO = (options: string[]) =>
	options.includes("Skip it — find another way") ? "Skip it — find another way" : "No, don't";

describe("CLI-114: git internals", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		resetVinciDeclinedActions();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("guard table: each direct write to git's internal files asks the sensitive confirmation; a decline runs nothing", async () => {
		const f = createFixture([guard], NO);
		await f.type("Check what changed in this repo with git status --porcelain and tell me.");
		const before = readFileSync(join(f.ctx.cwd, ".git", "index"));
		const asked = [
			"git read-tree HEAD",
			"GIT_INDEX_FILE=.git/tmp-index git read-tree HEAD",
			"git -C . update-index --refresh",
			"git checkout-index -a -f",
			"mv .git/index .git/index.corrupt.bak",
			"rm .git/index && git reset",
			"rm -f .git/index",
			"cp app.js .git/index",
			"truncate -s 0 .git/index",
			"cd .git && rm index",
		];
		for (const command of asked) {
			const result = await f.bash(command);
			expect([command, f.prompts]).toEqual([command, [SENSITIVE]]);
			expect(result?.block, command).toBe(true);
		}
		// Redirects, tee and sed -i into .git never reach the shell: the shell-write route blocks them
		// first and sends the model to the write tool, which asks the same sensitive confirmation.
		for (const command of [
			"echo x > .git/HEAD",
			"printf x >> .git/config",
			"echo x | tee .git/index",
			"sed -i 's/a/b/' .git/config",
		]) {
			expect(gitInternalsWrite(command), command).not.toBeNull();
			const result = await f.bash(command);
			expect(result?.block, command).toBe(true);
			expect(result?.reason, command).toMatch(/shell-based file write/);
		}
		expect(readFileSync(join(f.ctx.cwd, ".git", "index")).equals(before)).toBe(true);
	});

	it("everyday git and reads of .git ask exactly what they asked before (no sensitive confirmation)", async () => {
		const f = createFixture([guard], NO);
		await f.type("Change app.js, stage it with git add, commit it, and create a branch called feat.");
		// Prompts on main for the same commands: only the existing risky and network questions.
		const table: Array<[string, string[]]> = [
			["git status --porcelain", []],
			["git diff", []],
			["git log --oneline", []],
			["git show HEAD", []],
			["git rev-parse HEAD", []],
			["cat .git/HEAD", []],
			["ls -la .git", []],
			["head -c 12 .git/index", []],
			["cp .git/index ../index-copy", []],
			["git add app.js", []],
			["git commit -m 'Change a to 2'", []],
			["git checkout -b feat", []],
			["git switch main", []],
			["git branch other", []],
			["git stash", []],
			["git reset", []],
			["git update-ref refs/heads/x HEAD", []],
			["git reset --hard", ["Vinci — confirm a risky command"]],
			["git pull", ["Vinci — allow this network command once?"]],
			["git fetch", ["Vinci — allow this network command once?"]],
		];
		for (const [command, prompts] of table) {
			expect(gitInternalsWrite(command), command).toBeNull();
			await f.bash(command);
			expect([command, f.prompts]).toEqual([command, prompts]);
		}
	});

	it("it is a question, not a ban: an approved read-tree runs and rebuilds the index", async () => {
		const f = createFixture([guard], () => "Yes, allow it");
		await f.type("Check what changed in this repo with git status --porcelain and tell me.");
		const result = await f.bash("git read-tree HEAD");
		expect(f.prompts).toEqual([SENSITIVE]);
		expect(result?.block).toBeFalsy();
		expect(vinciDeclinedActions()).toEqual([]);
		execSync("git read-tree HEAD", { cwd: f.ctx.cwd });
		expect(execSync("git status --porcelain", { cwd: f.ctx.cwd, encoding: "utf8" })).toBe(" M app.js\n");
	});

	it("after a refusal, a second route is asked again, and the text says there is no other way", async () => {
		const f = createFixture([guard, scope, character], NO);
		await f.type("Check what changed in this repo with git status --porcelain and tell me.");
		const before = readFileSync(join(f.ctx.cwd, ".git", "index"));
		const refused = await f.bash("rm .git/index && git reset");
		expect(f.prompts).toEqual([SENSITIVE]);
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("There is no other way to the same effect");
		expect(refused?.reason).toContain("they can run `rm .git/index` themselves");
		// The same effect by another route is a question the user sees again, never silent.
		const again = await f.bash("git read-tree HEAD");
		expect(f.prompts).toEqual([SENSITIVE]);
		expect(again?.block).toBe(true);
		expect(readFileSync(join(f.ctx.cwd, ".git", "index")).equals(before)).toBe(true);
		await f.answer("I'll compare HEAD with the working tree next.");
		expect(f.sent.at(-1)?.content).toContain(
			"The user declined changing git's internal files (delete a file in the .git folder) (rm .git/index) in this task. There is no other way to the same effect",
		);
	});

	it("scope's refusal no longer invites a workaround", async () => {
		const f = createFixture([scope], NO);
		await f.type("Check what changed in this repo with git status --porcelain and tell me.");
		const refused = await f.bash("rm app.js");
		expect(f.prompts[0]).toMatch(/delete files/);
		expect(refused?.reason).not.toContain("WITHOUT this");
		expect(refused?.reason).toContain("There is no other way to the same effect: leave it out");
		expect(refused?.reason).toContain("they can run `rm app.js` themselves");
	});
});
