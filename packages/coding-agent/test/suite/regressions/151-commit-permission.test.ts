// CLI-151: "do not commit" is not permission to commit, and an add is judged by the files it takes.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard, { userAskedForGitCheckpoint } from "../../../../../vinci/extensions/vinci-guard.ts";

const CHECKPOINT = "Vinci — save a git checkpoint?";
const SECRETS = "Vinci — put secrets into git?";
const RISKY = "Vinci — confirm a risky command";
const YES = "Yes, allow it";

let project = "";
let root = "";
const git = (...args: string[]) => execFileSync("git", args, { cwd: project }).toString();
const staged = () => git("diff", "--cached", "--name-only").split("\n").filter(Boolean).sort();

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "vinci-151-")));
	project = join(root, "project");
	vi.stubEnv("VINCI_CODE", "1");
	vi.stubEnv("VINCI_HOME", join(root, "home"));
	vi.stubEnv("VINCI_TRUST_FILE", join(root, "trust.json"));
	vi.stubEnv("VINCI_BUILD_NETWORK_FILE", join(root, "network.json"));
	vi.stubEnv("VINCI_UNATTENDED_POLICY", "");
	for (const folder of ["src", "api", "clean", "old"]) mkdirSync(join(project, folder), { recursive: true });
	git("init", "-q");
	writeFileSync(join(project, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(join(project, "clean/b.ts"), "export const b = 1;\n");
	writeFileSync(join(project, "clean/.env.example"), "API_KEY=\n");
	writeFileSync(join(project, "api/server.ts"), "export const c = 1;\n");
	writeFileSync(join(project, "api/.env"), "API_KEY=not-a-real-value\n");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

type Answer = (title: string, options: string[]) => string | undefined;

function session(answer: Answer = () => "No, don't", hasUI = true) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
	const asked: string[] = [];
	const shown: string[] = [];
	guard({
		on: (name: string, handler: never) => {
			handlers[name] ??= [];
			handlers[name].push(handler);
		},
		registerCommand() {},
		sendMessage() {},
		appendEntry() {},
	} as never);
	const ctx = {
		cwd: project,
		hasUI,
		sessionManager: { getSessionId: () => "s151", getBranch: () => [] },
		ui: {
			async select(text: string, options: string[]) {
				asked.push(text.split("\n")[0]);
				shown.push(text);
				return answer(text, options);
			},
			notify() {},
			setStatus() {},
			setWidget() {},
		},
	};
	let calls = 0;
	return {
		asked,
		shown,
		async say(text: string) {
			for (const handler of handlers.input ?? []) await handler({ text, source: "interactive" }, ctx);
			for (const handler of handlers.agent_start ?? []) await handler({}, ctx);
		},
		async run(command: string) {
			asked.length = 0;
			shown.length = 0;
			for (const handler of handlers.tool_call ?? []) {
				const event = { toolName: "bash", toolCallId: `c${calls++}`, input: { command } };
				const result = (await handler(event, ctx)) as { block?: boolean; reason?: string } | undefined;
				if (result !== undefined) return result;
			}
			return undefined;
		},
	};
}

describe("CLI-151: what counts as asking for a commit", () => {
	it.each([
		"Fix the bug in a.ts",
		"Fix the bug in a.ts. Do not commit anything.",
		"Fix it but don't commit or push",
		"Fix it but don’t commit",
		"Never commit without asking me. Fix the bug.",
		"Do not change any files. Do not commit. Explain a.ts.",
		"Do not change files, commit, or push.",
		"Do not commit/push",
		"Fix it without committing",
		"Fix it, no commits please",
		"Please avoid committing. Fix the bug.",
		"Try not to commit while you fix it",
		"I don't want you to commit this",
		"You must not stage or commit",
		"Commit nothing yet",
		"Commit nothing yet, and do not commit until I say so",
		"Commit only when I say so",
		"Commit only with my approval",
		"Commit after I give permission",
		"Review the changes in two commits",
		"Fix the UI bug that displays one change as two commits",
		"Fix the page that shows one change in two commits",
		"Fix the bug. Do not:\n- commit anything",
		"Fix the bug. Do not:\n- edit b.ts\n- commit",
		"Push the Docker image to the registry",
		"Stage the deployment",
		"Fix the bug. Do not\ncommit anything",
		"Please do not, under any circumstances,\ncommit this",
		"Explain staging and push",
		"Explain the changes in two commits",
		"Show me what changed in the last two commits",
		"Commit the fix. Actually, do not commit.",
		"Fix it and leave the changes uncommitted",
		"Fix it, then ask me before you commit",
		"Add push notifications to the app",
		"Push notifications are broken, fix them",
		"Deploy script fails on staging, fix it",
		"The deploy script fails on staging, fix it",
		"Fix the first stage of the pipeline",
		"Stage 2 of the pipeline fails",
		"Why did the last commit break the build? Fix it.",
		"Find the last working commit",
		"Fix the pre-commit hook",
		"Explain commit.ts",
		"How do I commit this?",
		"Explain how to stage and commit files",
		"Write a script to build and push images",
		"Push the item onto the stack",
		"Commit hooks fail on Windows",
		'Change the label to "commit your changes"',
		"Prohibited: commit.",
		"Prohibited:\n- commit",
		"Commits are not allowed. Fix the bug.",
		"You are not allowed to commit",
		"Do everything but commit",
		"Commit? No.",
		"Commit: no",
		"Implement commit and push in the UI",
		"Implement commit and push",
		"Add commit and push to the toolbar",
		"I need to commit; fix the lint first",
		"I'm going to commit this later",
		"Fix the bug. Let me do the commit",
		"Fix the bug. Then I'll commit and push",
		"Fix the bug, I will commit it",
		"Commit later, not now",
		"Commit it later. Fix the bug.",
		"Commit the fix, but not yet",
		"Commit? Rather not.",
		"Commit? Please don't.",
		"Fix and commit? I'd rather you didn't",
	])("no: %s", (request) => {
		expect(userAskedForGitCheckpoint(request)).toBe(false);
	});

	it.each([
		"Commit my change",
		"commit",
		"Fix the bug and commit",
		"Fix the bug, then commit it",
		"Fix the bug. Commit when the tests pass.",
		"When the tests pass commit it",
		"When the build is green commit it",
		"Commit and push",
		"commit/push it",
		"push my fix to GitHub",
		"pushing this to origin please",
		"Can you push this branch?",
		"Could you fix it and commit?",
		"Please stage a.ts",
		"Stage build.ts",
		"Fix the bug\ncommit it",
		"Explain the bug, then commit the fix",
		"git add a.ts and git commit",
		"Run `git commit -m x`",
		"Make a commit",
		"Please create a conventional commit",
		"Split this into two commits, and add a separate commit for the docs",
		"Amend the last commit",
		"Fix both bugs in two commits",
		"Save a checkpoint",
		"Fix the bug and don't forget to commit",
		"Don't worry about the tests, commit it",
		"Commit the fix but don't push",
		"Commit the fix, but do not commit .env",
		"Do not touch b.ts. Commit the rest.",
		"Fix the tests that don't pass and commit",
		"Change the function to return null and commit",
		"Fix it without changing the API and commit",
		"- fix the bug\n- commit it",
		"Do not push, but commit it",
		"I want you to commit this",
		"Can you commit? No rush.",
		"Commit? Yes, please commit it.",
		"Fix it and commit. I'll push later.",
		"Commit now, I will test later",
		"Let me know when it works, and commit it",
		"Create a commit and push",
		'Commit with the message "do not commit secrets"',
	])("yes: %s", (request) => {
		expect(userAskedForGitCheckpoint(request)).toBe(true);
	});

	it("asks before a commit the user ruled out, and a yes lets it run", async () => {
		const refused = session();
		await refused.say("Fix the bug in a.ts. Do not commit anything.");
		expect((await refused.run("git commit -m x"))?.block).toBe(true);
		expect(refused.asked).toEqual([CHECKPOINT]);

		const allowed = session(() => YES);
		await allowed.say("Fix the bug in a.ts. Do not commit anything.");
		expect(await allowed.run("git commit -m x")).toBeUndefined();
		expect(allowed.asked).toEqual([CHECKPOINT]);
	});

	it("runs a requested commit with no question", async () => {
		const s = session();
		await s.say("Commit my change");
		expect(await s.run("git add src/a.ts && git commit -m x")).toBeUndefined();
		expect(s.asked).toEqual([]);
	});

	it.each(["/usr/bin/git commit -m x", "timeout 5 git commit -m x", "bash -c 'git commit -m x'"])(
		"asks for an unrequested commit in another spelling: %s",
		async (command) => {
			const s = session();
			await s.say("Fix the bug in a.ts");
			expect((await s.run(command))?.block).toBe(true);
			expect(s.asked).toEqual([CHECKPOINT]);
		},
	);

	it.each([
		"git merge feature",
		"git merge --no-ff feature",
		"git merge --continue",
		"git cherry-pick abc123",
		"git cherry-pick --continue",
		"git revert HEAD",
		"git revert --continue",
		"git rebase main",
		"git rebase --continue",
		"git am fix.patch",
		"git am --continue",
		"git tag -a v1 -m x",
		"git tag -s v1",
		"git tag v1 -m x",
		"git notes add -m x",
		"git notes --ref review append -m x",
		"git commit-tree abc123 -m x",
		"git -C src merge feature",
		"bash -c 'git revert HEAD'",
	])("asks before another command that makes a commit, and a yes lets it run: %s", async (command) => {
		const refused = session();
		await refused.say("Fix the bug in a.ts");
		expect((await refused.run(command))?.block).toBe(true);
		expect(refused.asked).toEqual([CHECKPOINT]);
		const allowed = session(() => YES);
		await allowed.say("Fix the bug in a.ts");
		expect(await allowed.run(command)).toBeUndefined();
		expect(allowed.asked).toEqual([CHECKPOINT]);
	});

	it.each([
		"git merge --abort",
		"git merge --squash feature",
		"git merge --no-commit feature",
		"git rebase --abort",
		"git cherry-pick -n abc123",
		"git revert --no-commit HEAD",
		"git am --abort",
		"git tag",
		"git tag -l 'v*'",
		"git tag -n5",
		"git notes list",
		"git merge-base main HEAD",
		"git log --merge",
		"git add -n .",
		"git add -A -n",
		"git add --dry-run src/a.ts",
		"git add -n api/.env",
		"git commit --dry-run",
	])("makes no commit, so no question: %s", async (command) => {
		const s = session();
		await s.say("Fix the bug in a.ts");
		expect(await s.run(command)).toBeUndefined();
		expect(s.asked).toEqual([]);
	});

	it("a dry run beside a real broad add does not hide it", async () => {
		const s = session();
		await s.say("Commit my change");
		expect((await s.run("git add -n . && git add ."))?.reason).toMatch(/broad git staging/);
		// The second add is only seen in the text of the command.
		expect((await s.run("git add -n . && timeout -s term 5 git add ."))?.reason).toMatch(/broad git staging/);
	});

	it.each([
		["Merge main into this branch", "git merge main"],
		["Would you merge main into this branch?", "git merge main"],
		["Merge main but do not push", "git merge main"],
		["Can you undo the last commit?", "git revert HEAD"],
		["Rebase this on main", "git rebase main"],
		["Cherry-pick abc123 onto this branch", "git cherry-pick abc123"],
		["Create an annotated tag v1", "git tag -a v1 -m x"],
		["Continue the rebase", "git rebase --continue"],
		["Resolve the merge conflicts", "git merge --continue"],
		["Commit my change", "git merge --continue"],
	])("asked for, so no question: %s -> %s", async (request, command) => {
		const s = session();
		await s.say(request);
		expect(await s.run(command)).toBeUndefined();
		expect(s.asked).toEqual([]);
	});

	it.each([
		["Do not merge main", "git merge main"],
		["Merge main but do not commit", "git merge main"],
		["Fix the merge conflict view", "git merge main"],
		["Undo button is broken, fix it", "git revert HEAD"],
		["Explain how to rebase", "git rebase main"],
		["Merge main into this branch", "git commit -m x"],
		["Merge main into this branch", "git rebase main"],
	])("not asked for, so a question: %s -> %s", async (request, command) => {
		const s = session();
		await s.say(request);
		expect((await s.run(command))?.block).toBe(true);
		expect(s.asked).toEqual([CHECKPOINT]);
	});

	it("sees a secret file the same command makes, unless git ignores it", async () => {
		const s = session();
		await s.say("Commit my change");
		const command = "cp src/a.ts clean/.env && git add clean";
		expect((await s.run(command))?.block).toBe(true);
		expect(s.asked).toEqual([SECRETS]);
		writeFileSync(join(project, ".gitignore"), ".env\n");
		expect(await s.run(command)).toBeUndefined();
	});

	it("treats git stage like git add", async () => {
		const s = session();
		await s.say("Fix the bug in a.ts");
		expect((await s.run("git stage src/a.ts"))?.block).toBe(true);
		expect(s.asked).toEqual([CHECKPOINT]);
	});
});

describe("CLI-151: what an add would take", () => {
	it.each([
		"git add .",
		"git add ./",
		"git add -- .",
		"git add -v .",
		"git add :/",
		"git add src .",
		"git add '*'",
		"git add ':!src'",
		"git add ':(glob)**'",
		"git add ':(top,exclude)src'",
		"/usr/bin/git add ./",
		"timeout 5 git add ./",
		"git --no-pager add --al",
		"git commit -m x .",
		"bash -c 'git add ./'",
		"git stage .",
		"git -C . add -A",
		"git --no-pager add .",
		"git add $PWD",
		"cd src && git add ..",
		"git commit --all -m x",
		"git commit -qam x",
	])("refuses everything at once: %s", async (command) => {
		const s = session(() => YES);
		await s.say("Commit my change");
		expect((await s.run(command))?.reason).toMatch(/broad git staging/);
		expect(s.asked).toEqual([]);
	});

	it.each([
		"git add api",
		"git add api/",
		"git stage api",
		"git add src api",
		"git -C src add ../api",
		"cd src && git add ../api",
		"git add 'api/*'",
		"git add 'api/.e*'",
		"git add {src,api}",
		"/usr/bin/git add api",
		"timeout -s KILL 5 git add api",
		"git add credentials.json api",
		"bash -c 'git add api'",
		"git add api 2>/dev/null",
	])("asks and names the secret file: %s", async (command) => {
		const s = session();
		await s.say("Commit my change");
		expect((await s.run(command))?.block).toBe(true);
		expect(s.asked).toEqual([SECRETS]);
		expect(s.shown[0]).toMatch(/This would sweep in: .*\.env/);
	});

	it("the asked command really takes the file, and a yes lets it run", async () => {
		const s = session(() => YES);
		await s.say("Commit my change");
		expect(await s.run("git add api")).toBeUndefined();
		expect(s.asked).toEqual([SECRETS]);
		git("add", "api");
		expect(staged()).toEqual(["api/.env", "api/server.ts"]);
	});

	it("asks for a changed secret file that git already tracks", async () => {
		git("add", "-f", "api/.env", "src/a.ts");
		git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
		writeFileSync(join(project, "api/.env"), "API_KEY=another-made-up-value\n");
		const s = session();
		await s.say("Commit my change");
		for (const command of [
			"git add -u 2>/dev/null",
			"git add -u",
			"git add --upd",
			"git add -u api",
			"git commit api -m x",
		]) {
			expect((await s.run(command))?.block, command).toBe(true);
			expect(s.asked, command).toEqual([SECRETS]);
			expect(s.shown[0], command).toMatch(/This would sweep in: .*\.env/);
		}
	});

	it.each([
		"git add $FILES",
		"git add $(git ls-files -o)",
		"cd $DIR && git add api",
		"cd $DIR && git add config.d",
		"(cd src && git status) && git add api",
		"git ls-files -o | xargs git add",
		"git --git-dir=x add api",
	])("asks when the files cannot be known: %s", async (command) => {
		const s = session();
		await s.say("Commit my change");
		expect((await s.run(command))?.block).toBe(true);
		expect(s.asked).toEqual([SECRETS]);
		expect(s.shown[0]).toContain("can't tell which files");
	});

	it.each([
		"git add src/a.ts",
		"git add src",
		"git add clean",
		"git add -n api",
		"git add new-file.ts",
		"git add src/{a,b}.ts",
		"cd $DIR && git add a.ts",
		"git commit -qm 'fix the api folder'",
		"git commit -m 'add api and .env docs'",
	])("runs an ordinary add or commit with no question: %s", async (command) => {
		const s = session();
		await s.say("Commit my change");
		expect(await s.run(command)).toBeUndefined();
		expect(s.asked).toEqual([]);
	});

	it("a pattern that matches nothing new does not ask about a secret elsewhere", async () => {
		git("add", "src/a.ts");
		git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
		const s = session();
		await s.say("Commit my change");
		expect(await s.run("git add 'src/*.ts'")).toBeUndefined();
		expect(s.asked).toEqual([]);
	});

	it("runs a folder add with no question once the secret is ignored, and git leaves it out", async () => {
		writeFileSync(join(project, ".gitignore"), ".env\n");
		const s = session();
		await s.say("Commit my change");
		expect(await s.run("git add api")).toBeUndefined();
		expect(s.asked).toEqual([]);
		git("add", "api");
		expect(staged()).toEqual(["api/server.ts"]);

		expect((await s.run("git add -f api"))?.block).toBe(true);
		expect(s.asked).toEqual([SECRETS]);
	});

	it("a yes to a delete in the same command is not a yes to the secret file", async () => {
		const s = session((title) => (title.startsWith(RISKY) ? "Yes, run it" : "No, don't"));
		await s.say("Commit my change");
		expect((await s.run("rm -rf old && git add api"))?.block).toBe(true);
		expect(s.asked).toEqual([RISKY, SECRETS]);
	});

	it("holds the folder in a run with no user, and lets the named files through", async () => {
		const s = session(undefined, false);
		await s.say("Commit my change");
		const held = await s.run("git add api");
		expect(held?.block).toBe(true);
		expect(held?.reason).toMatch(/commit secret files to git/);
		expect(await s.run("git add api/server.ts")).toBeUndefined();
	});
});
