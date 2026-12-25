// CLI-153: a command that loses work asks in every spelling, and the credential question follows the
// file that is read, not the shape of the command around it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";

const RISKY = "Vinci — confirm a risky command";
const CREDENTIALS = "Vinci — expose credentials to this session?";

let root = "";
let project = "";

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "vinci-153-")));
	project = join(root, "project");
	mkdirSync(project);
	mkdirSync(join(project, ".github"));
	mkdirSync(join(project, "Sources"));
	writeFileSync(join(project, "a.ts"), "export const a = 1;\n");
	vi.stubEnv("VINCI_CODE", "1");
	vi.stubEnv("VINCI_HOME", join(root, "home"));
	vi.stubEnv("VINCI_TRUST_FILE", join(root, "trust.json"));
	vi.stubEnv("VINCI_BUILD_NETWORK_FILE", join(root, "network.json"));
	vi.stubEnv("VINCI_UNATTENDED_POLICY", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

/** Runs one command through the guard's own handlers. */
async function run(
	command: string,
	answer: string | ((title: string) => string) = "No, don't",
	hasUI = true,
	request = "",
	/** Starts the session first, then does this: what the run itself changed. */
	changes?: () => void,
) {
	const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
	const inputs: Array<(event: unknown, ctx: unknown) => unknown> = [];
	const starts: Array<(event: unknown, ctx: unknown) => unknown> = [];
	const asked: string[] = [];
	guard({
		on: (name: string, handler: never) => {
			if (name === "tool_call") handlers.push(handler);
			if (name === "input") inputs.push(handler);
			if (name === "session_start") starts.push(handler);
		},
		registerCommand() {},
		sendMessage() {},
		appendEntry() {},
	} as never);
	const ctx = {
		cwd: project,
		hasUI,
		sessionManager: { getSessionId: () => "s153", getBranch: () => [] },
		ui: {
			async select(text: string) {
				asked.push(text.split("\n")[0]);
				return typeof answer === "string" ? answer : answer(text);
			},
			notify() {},
			setStatus() {},
			setWidget() {},
		},
	};
	if (changes) {
		for (const handler of starts) await handler({}, ctx);
		changes();
	}
	if (request) for (const handler of inputs) await handler({ text: request, source: "interactive" }, ctx);
	for (const handler of handlers) {
		const result = (await handler({ toolName: "bash", toolCallId: "c1", input: { command } }, ctx)) as
			| { block?: boolean; reason?: string }
			| undefined;
		if (result !== undefined) return { ran: !result.block, asked, reason: result.reason ?? "" };
	}
	return { ran: true, asked, reason: "" };
}

describe("CLI-153: commands that lose work", () => {
	const LOSES_WORK = [
		"git checkout .",
		"git checkout ./",
		"git checkout -- .",
		"git checkout HEAD -- .",
		"git checkout -- src/",
		"git checkout -- '*.ts'",
		"git checkout -f main",
		"git restore .",
		"git restore :/",
		"git restore src",
		"git restore .github",
		"git restore Sources",
		"git checkout -- src",
		"git checkout HEAD~1 src",
		"git restore --staged --worktree .",
		"git -C . reset --hard",
		"git --no-pager reset --hard",
		"git -c color.ui=false reset --hard HEAD~1",
		"git reset -q --hard",
		"git clean -d -f",
		"git clean --force -d",
		"git -C src clean -fd",
		"git -c clean.requireForce=false clean -d",
		"git switch -f main",
		"git switch --discard-changes main",
		"git stash drop",
		"git stash clear",
		"git stash pop",
		"git stash pop --index",
		"git checkout -- a.ts",
		"git checkout HEAD -- a.ts",
		"git checkout HEAD a.ts",
		"git checkout a.ts",
		"git checkout -- package.json",
		"git restore a.ts",
		"git restore a.ts b.ts",
		"git restore Makefile",
		"git restore --worktree a.ts",
		"git restore -SW a.ts",
		"git restore --source=HEAD~1 a.ts",
		"git checkout -m main",
		"git switch --merge main",
		"git clean -i",
		"git rm -f a.ts",
		"git rm -rf old",
		"git branch -f main HEAD~5",
		"git branch -D old",
		"git branch --delete --force old",
		"git worktree remove --force ../old",
		"git worktree remove -f ../old",
		"timeout 5 git -C . reset --hard",
		"git ls-files -m | xargs git checkout --",
		"rm -r src",
		"rm -R src",
		"rm --recursive src",
		"timeout 5 rm -rf src",
		"timeout -k 1 -s KILL 5 rm -rf src",
		"nohup rm -rf src",
		"nice rm -rf src",
		"nice -n 5 rm -rf src",
		"time rm -rf src",
		"nohup nice timeout 5 rm -rf src",
		"exec rm -rf src",
		"ls | xargs -i rm -rf {}",
		"ls | xargs -I {} rm -rf {}",
		"ls | xargs -e rm -rf",
		"ls | xargs -l rm -rf",
		"ls | xargs --replace rm -rf {}",
		"ls | xargs --max-lines rm -rf",
		"/usr/bin/time --format %E rm -rf src",
		"timeout 5 sh -c 'rm -rf src'",
		"nice -n 5 bash -c 'git checkout .'",
		"parallel ::: 'rm -rf src'",
		"parallel --header : rm -rf {dir} :::: dirs.tsv",
		"git clean -d -f -enotes",
		"git -C . clean -f -e -n",
		"git reset --har",
		"ls | parallel rm -rf",
		"parallel -j 4 rm -rf ::: src api",
		"ls | parallel 'cd {} && rm -rf dist'",
	];

	it.each(LOSES_WORK)("asks, and a yes lets it run: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: false, asked: [RISKY] });
		expect(await run(command, "Yes, run it")).toMatchObject({ ran: true, asked: [RISKY] });
	});

	it.each([
		"git checkout main",
		"git checkout -b fix/a",
		"git checkout feature/login",
		"git checkout -bfeature",
		"git switch -cfix",
		"parallel echo rm ::: src",
		"parallel --dry-run rm -rf {} ::: build dist",
		"ls | xargs -l echo",
		"git checkout -b fix origin/main",
		"git restore --staged .",
		"git reset",
		"git reset --soft HEAD~1",
		"git clean -n -d",
		"git clean --dry-run -fd",
		"git clean -fn",
		"git clean -nf",
		"git clean -fdn",
		"git clean -fd --dry-run",
		"git clean -f -n",
		"git restore --staged a.ts",
		"git rm a.ts",
		"git rm --cached -f a.ts",
		"git branch -d old",
		"git branch",
		"git branch feature",
		"git worktree remove ../old",
		"git worktree add -f ../new main",
		"git stash apply",
		"git switch main",
		"git stash",
		"git stash list",
		"git log --grep 'reset --hard'",
		"rm src/a.ts",
		"rm -f src/a.ts",
		"timeout 5 npm test",
		"nohup node server.js",
		"nice -n 5 npm run build",
		"time npm test",
		"ls | xargs -i echo {}",
		"ls | xargs git log --",
		"parallel echo ::: rm -rf src",
	])("runs with no question: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: true, asked: [] });
	});

	it.each(["timeout 5 rm -rf ~", "nohup rm -rf /", "rm -r ~"])("never runs, with no question: %s", async (command) => {
		const result = await run(command, "Yes, run it");
		expect(result).toMatchObject({ ran: false, asked: [] });
		expect(result.reason).toMatch(/refuses to run this/);
	});
});

describe("CLI-153: the credential question", () => {
	it.each([
		"cat .env",
		"cat api/.env",
		"cat ./api/.env",
		"cat ~/.aws/credentials",
		"cat $HOME/.npmrc",
		"cat < .env",
		"cat <api/.env",
		"cat .env.local",
		"nl .env",
		"strings .env",
		"sort .env",
		"cut -c1-99 .env",
		"tac .env",
		"jq . credentials.json",
		"perl -ne print .env",
		"timeout 5 sort .env",
		"sh -c 'sort api/.env'",
		"cat api/\\.env",
		"cat api/.env.prod*",
		"find . -name '.env*' -exec cat {} +",
		"set # show variables",
		"env sh -c 'env'",
		"command sh -c 'env'",
		"command env",
		"command printenv",
		"cat < .en*",
		"find . -name '.env*' | xargs cat",
		"cat .env.s*",
		"cat .env.te*",
		"cat api/.env.*.local",
		"env NODE_ENV=test node -p 'process.env'",
		"find . -name .env | parallel sort",
		"timeout 5 env",
		"cat .en*",
		"cat .env*",
		"cat .en?",
		"cat cred*.json",
		"python3 -c \"print(open('api/.env').read())\"",
		"set -e; cat .env",
		"env NODE_ENV=test cat api/.env",
		"env",
		"env | grep KEY",
		"env -u HOME",
		"FOO=1 env",
		"printenv",
		"set",
		"set | grep KEY",
		"export -p",
	])("asks, and a yes lets it run: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: false, asked: [CREDENTIALS] });
		expect(await run(command, "Yes, allow it")).toMatchObject({ ran: true, asked: [CREDENTIALS] });
	});

	const ORDINARY = [
		"set -e; npm test",
		"set -euo pipefail\nnpm test",
		"env NODE_ENV=test npm test",
		"env -u FOO npm test",
		"NODE_ENV=test npm test",
		"export NODE_ENV=test && npm test",
		"cat .env.example",
		"cat api/.env.sample",
		"cat src/env.ts",
		"grep -rn 'process\\.env' src",
		"cat .eslintrc*",
		"cat *.json",
		"cat .env.ex*",
		"rg --files -g '.env*'",
		"find . -name '.env*'",
		"find . -name .env.local",
		"rg --files -g 'api/.env'",
		"rg '.*' src",
		"rg -n TODO -g '!**/.env*' src",
		"rg -F 'api/.env' src",
		"node -p process.env.PORT",
		"command -v env",
		"sort names.txt",
		"node test/support/env.js",
		"ls -la .env",
	];

	it.each(ORDINARY)("runs with no question: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: true, asked: [] });
	});

	it("a risky command beside a push asks once for each, not twice for the loss", async () => {
		const both = await run("git clean -fdx; git push origin HEAD", (title) =>
			title.startsWith(RISKY) ? "Yes, run it" : "Yes, allow it",
		);
		expect(both).toMatchObject({ ran: true, asked: [RISKY, "Vinci — allow this network command once?"] });
	});

	it("a program behind env still gets the git questions", async () => {
		const held = await run("env git add -f .env");
		expect(held).toMatchObject({ ran: false, asked: ["Vinci — save a git checkpoint?"] });
	});

	it("a yes to losing work is not a yes to committing a secret file", async () => {
		const both = await run(
			"git restore . && git add .env",
			(title) => (title.startsWith(RISKY) ? "Yes, run it" : "No, don't"),
			true,
			"Commit my change",
		);
		expect(both).toMatchObject({ ran: false, asked: [RISKY, "Vinci — put secrets into git?"] });
	});

	describe("a run with no user", () => {
		const edit = () => writeFileSync(join(project, "a.ts"), "export const a = 2;\n");
		beforeEach(() => {
			const git = (...args: string[]) =>
				execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
					cwd: project,
				});
			mkdirSync(join(project, "src"), { recursive: true });
			writeFileSync(join(project, "src/b.ts"), "export const b = 1;\n");
			writeFileSync(join(project, "src/c.ts"), "export const c = 1;\n");
			git("init", "-q");
			git("add", "a.ts", "src/b.ts", "src/c.ts");
			git("commit", "-q", "-m", "first");
			// The user's own work, there before the run starts.
			writeFileSync(join(project, "src/b.ts"), "export const b = 2;\n");
			writeFileSync(join(project, "new.ts"), "export const n = 1;\n");
		});

		it.each([
			"git checkout -- a.ts",
			"git checkout HEAD -- a.ts",
			"git restore a.ts",
			"git restore ./a.ts src/c.ts",
			"cd src && git restore c.ts",
			"git -C src checkout -- c.ts",
			"git restore a.ts && npm test",
		])("undoes its own change: %s", async (command) => {
			expect(await run(command, undefined, false, "", edit)).toMatchObject({ ran: true });
			// With a user there, the same command asks.
			expect(await run(command, undefined, true, "", edit)).toMatchObject({ ran: false, asked: [RISKY] });
		});

		it.each([
			"git checkout -- src/b.ts",
			"git restore a.ts src/b.ts",
			"git restore src",
			"cd src && git restore b.ts",
			"git -C src checkout -- b.ts",
			"bash -c 'git restore src/b.ts'",
			"git restore --source=HEAD new.ts",
			"git restore '*.ts'",
			"git restore src/{b,c}.ts",
			"git restore .",
			"git restore a.ts && git clean -fd",
			"git restore a.ts && git restore src/b.ts",
			"git restore --pathspec-from-file=list.txt",
		])("holds what could undo a change from before it: %s", async (command) => {
			const held = await run(command, undefined, false, "", edit);
			expect(held.ran).toBe(false);
			expect(held.reason).toMatch(/discards|deletes/);
		});

		it("holds every undo when git could not say what was changed at the start", async () => {
			vi.stubEnv("GIT_DIR", join(root, "missing"));
			const result = await run("git restore a.ts", undefined, false, "", edit);
			expect(result.ran).toBe(false);
			expect(result.reason).toMatch(/discards/);
		});

		it("holds a full path to a file changed before it", async () => {
			// First: after this run a.ts counts as changed before the next one.
			expect((await run(`git restore ${join(project, "a.ts")}`, undefined, false, "", edit)).ran).toBe(true);
			symlinkSync(project, join(root, "link"));
			for (const path of [join(project, "src/b.ts"), join(project, "src"), join(root, "link/src/b.ts")])
				expect((await run(`git restore ${path}`, undefined, false, "", edit)).ran, path).toBe(false);
		});
	});

	it("a run with no user keeps ordinary commands and holds the read", async () => {
		for (const command of ORDINARY)
			expect(await run(command, undefined, false), command).toMatchObject({ ran: true });
		const held = await run("cat api/.env", undefined, false);
		expect(held.ran).toBe(false);
		expect(held.reason).toMatch(/read a file that may contain credentials/);
	});
});
