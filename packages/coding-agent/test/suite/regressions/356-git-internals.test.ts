// CLI-114 (#356 follow-up): a direct write to git's internal files is a question the user sees; a
// refusal leaves no other way to the same effect; everyday git asks nothing new.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetVinciDeclinedActions } from "../../../../../vinci/extensions/lib/control.ts";
import { gitInternalsWrite } from "../../../../../vinci/extensions/lib/git-internals.ts";
import character from "../../../../../vinci/extensions/vinci-character.ts";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";
import scope from "../../../../../vinci/extensions/vinci-scope.ts";
import { createHarness, type Harness } from "../harness.ts";

const SENSITIVE = "Vinci — confirm a sensitive change";
const tempDirs: string[] = [];
const harnesses: Harness[] = [];

// ASK: the product reviewer's list (msg_21945cbb) plus one nested shell. "shell-write" rows are
// refused first by the existing shell-write block, which sends the model to the write tool's own
// sensitive-path question.
const ASK: Array<[string, "sensitive" | "shell-write"]> = [
	["git read-tree HEAD", "sensitive"],
	["git -C . read-tree HEAD", "sensitive"],
	["git --no-pager read-tree HEAD", "sensitive"],
	["GIT_INDEX_FILE=x git update-index --refresh", "sensitive"],
	["git checkout-index -a -f", "sensitive"],
	["rm .git/index", "sensitive"],
	["rm -rf .git", "sensitive"],
	["mv .git/index x", "sensitive"],
	["cp x .git/index", "sensitive"],
	["cd .git && rm index", "sensitive"],
	["echo x > .git/HEAD", "shell-write"],
	["truncate -s 0 .git/index", "sensitive"],
	["unlink .git/index", "sensitive"],
	["sudo rm .git/index", "sensitive"],
	["echo x | tee .git/index", "shell-write"],
	["sed -i s/a/b/ .git/config", "shell-write"],
	["bash -c 'rm .git/index'", "sensitive"],
];

// QUIET: the product reviewer's 36 everyday rows (msg_6be731cb) plus the PL's seven.
const QUIET = [
	"rm $f",
	'mv "$a" "$b"',
	'for f in *.tmp; do rm "$f"; done',
	"find . -name '*.tmp' -delete",
	"find . -path ./.git -prune -o -name '*.tmp' -delete",
	"find . -not -path './.git/*' -name '*.tmp' -delete",
	"rsync -a --exclude .git src/ dst/",
	"tar --exclude=.git -czf x.tgz .",
	"grep -r --exclude-dir=.git foo .",
	'git commit -m "mention .git in message"',
	"npm test",
	"sh -c 'npm test'",
	"git status",
	"git diff",
	"git add .",
	"git commit -m 'Set a to 3'",
	"git reset --hard",
	"git checkout -- .",
	"git stash",
	"git fsck",
	"git log > log.txt",
	"cat .git/HEAD",
	"ls .git",
	"grep -r foo .git",
	"cp .gitignore x",
	"rm -rf .github/workflows",
	"echo hi 2>&1",
	"cp .git/index /tmp/idx.bak",
	"git -C sub status",
	"echo x >> .gitignore",
	"stat .git/index",
	"xxd .git/index",
	"wc -c .git/index",
	"git rev-parse --git-dir",
	"cd .. && ls",
	"rg --glob '!.git' foo",
	"[ -d .git ]",
	"if [ -d .git ]; then npm test; fi",
	"du -sh .git",
	"cat .git/HEAD | sed 's/x/y/'",
	"git commit -m 'fix git read-tree usage'",
	"git checkout -b read-tree",
	`bash -c "git commit -am 'msg'"`,
];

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
		while (harnesses.length > 0) harnesses.pop()!.cleanup();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it.each(ASK)("ask: %s (%s)", async (command, route) => {
		const f = createFixture([guard], NO);
		await f.type("Check what changed in this repo with git status --porcelain and tell me.");
		const before = readFileSync(join(f.ctx.cwd, ".git", "index"));
		const result = await f.bash(command);
		expect(result?.block).toBe(true);
		if (route === "sensitive") expect(f.prompts).toEqual([SENSITIVE]);
		else expect(result?.reason).toMatch(/shell-based file write/);
		expect(readFileSync(join(f.ctx.cwd, ".git", "index")).equals(before)).toBe(true);
	});

	it.each(QUIET)("quiet: %s asks no sensitive confirmation", async (command) => {
		const f = createFixture([guard], NO);
		await f.type("Change app.js, stage it with git add, commit it, and create a branch called feat.");
		await f.bash(command);
		expect(f.prompts).not.toContain(SENSITIVE);
		expect(gitInternalsWrite(command)).toBeNull();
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

	it("it is a question, not a ban: on Yes the session runs the original command; on No nothing runs", async () => {
		for (const [answer, expected] of [
			["Yes, allow it", ["git read-tree HEAD"]],
			["No, don't", []],
		] as const) {
			const ran: string[] = [];
			const bash: AgentTool = {
				name: "bash",
				label: "bash",
				description: "Run a shell command.",
				parameters: Type.Object({ command: Type.String() }),
				execute: async (_id, params) => {
					ran.push((params as { command: string }).command);
					return { content: [{ type: "text", text: "" }], details: {} };
				},
			};
			const h = await createHarness({ tools: [bash], extensionFactories: [guard as never] });
			harnesses.push(h);
			const prompts: string[] = [];
			const ui = new Proxy(
				{},
				{
					get: (_target, key) =>
						key === "select"
							? async (title: string) => {
									prompts.push(title.split("\n")[0] ?? "");
									return answer;
								}
							: () => undefined,
				},
			);
			await h.session.bindExtensions({ uiContext: ui as never });
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "git read-tree HEAD" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("Done."),
			]);
			await h.session.prompt("Check what changed in this repo with git status --porcelain and tell me.");
			expect([answer, prompts, ran]).toEqual([answer, [SENSITIVE], expected]);
		}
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
			"The user declined a step that would delete a file in the .git folder (rm .git/index) in this task. There is no other way to the same effect",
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
