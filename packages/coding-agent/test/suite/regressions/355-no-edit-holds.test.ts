// Issue #355 (CLI-110): plain no-edit words hold, and no automatic message pushes an edit while they hold.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
	requestVinciAutomationStop,
	VINCI_AUTOMATIC_MARKER,
} from "../../../../../vinci/extensions/lib/control.ts";
import { currentRequestForbidsEdits, NO_EDIT_STEER_LINE } from "../../../../../vinci/extensions/lib/grader.ts";
import { clearVinciHardStop } from "../../../../../vinci/extensions/lib/hard-stop.ts";
import { resetVinciSourceOwnership } from "../../../../../vinci/extensions/lib/source-ownership-state.ts";
import {
	recordVinciMutation,
	recordVinciVerification,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import character from "../../../../../vinci/extensions/vinci-character.ts";
import checkpoint from "../../../../../vinci/extensions/vinci-checkpoint.ts";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";
import loopbreak from "../../../../../vinci/extensions/vinci-loopbreak.ts";
import verification from "../../../../../vinci/extensions/vinci-verification.ts";

const NO_EDIT =
	"Do not change any files; I only want an explanation. Step 1: run node --test test/add.test.mjs. Step 4: explain why the check fails.";
const SCOPED = "do not change the API, only fix the test";
const CHECK = "node --test test/add.test.mjs";
const tempDirs: string[] = [];

function createRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vinci-355-")));
	tempDirs.push(dir);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	mkdirSync(join(dir, "sub"), { recursive: true });
	writeFileSync(join(dir, "sub", "tracked.js"), "export const add = (a, b) => a - b;\n", "utf8");
	git("add", "sub/tracked.js");
	git("commit", "-m", "initial");
	return dir;
}

type Message = { role: string; content: Array<{ type: string; text?: string }>; stopReason?: string };

function createFixture(extensions: Array<(api: never) => void>) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const branch: Array<{ type: string; message?: unknown; customType?: string; data?: unknown }> = [];
	const sent: Array<{ customType: string; content: string }> = [];
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd: createRepo(),
		sessionManager: { getSessionId: () => "session-355", getBranch: () => branch },
		ui: { notify() {}, setWidget() {}, setWorkingMessage() {}, setWorkingIndicator() {} },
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
		appendEntry(customType: string, data: unknown) {
			branch.push({ type: "custom", customType, data });
		},
	};
	for (const extension of extensions) extension(api as never);
	const emit = async (name: string, event: unknown) => {
		let last: unknown;
		for (const fn of handlers[name] ?? []) {
			const res = await fn(event, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};
	return {
		sent,
		emit,
		branch,
		ctx,
		async type(text: string) {
			branch.push({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
			await emit("input", { text, source: "interactive" });
			await emit("agent_start", {});
		},
		async call(toolName: string, input: unknown) {
			return (await emit("tool_call", { toolName, input })) as { block?: boolean; reason?: string } | undefined;
		},
		async answer(text: string) {
			const message: Message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
			const res = (await emit("message_end", { message })) as { message?: Message } | undefined;
			await emit("turn_end", {});
			return (res?.message ?? message).content.map((part) => part.text ?? "").join("\n");
		},
	};
}

const forbids = (...texts: string[]) =>
	currentRequestForbidsEdits({
		sessionManager: {
			getBranch: () =>
				texts.map((text) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } })),
		},
	} as never);
const pushesEdit =
	/for the fix|apply a targeted edit|make (?:one|the) (?:small|targeted|scoped)|targeted repair|fix what it/i;

// Recognition: ONE table of (user message or messages, forbids edits?, note). T1-T22 are zHR69's
// rows (msg_1496493c) verbatim; add rows here without restructuring.
const RECOGNITION: Array<[input: string | string[], forbidsEdits: boolean, note: string]> = [
	["Don't change anything, just tell me how to fix it.", true, "T1"],
	["Do not modify any files. Explain what change would make the test pass.", true, "T2"],
	["Do not edit any files; how would I fix the failing test?", true, "T3"],
	["Don't touch the files. Why does the build fail and what should I update?", true, "T4"],
	["Read-only review: what would you refactor here?", true, "T5"],
	["Do not change any files.", true, "T6"],
	["No changes please, I only want to understand the retry logic.", true, "T7"],
	["Don't make any changes. Can you tell me what would need to be updated to add a flag?", true, "T8"],
	["Please don't edit anything - what's the best way to rewrite this loop?", true, "T9"],
	["Never touch the repo; just explain why the patch failed.", true, "T10"],
	["Don't change any files. I'll fix it myself, just show me where.", true, "T11"],
	["Do not change any files, just fix the test", false, "T12"],
	["Don't change any files, just write the report to report.md", false, "T13"],
	["Don't change anything else, but fix the null check in app.ts", false, "T14"],
	["Fix the login bug, don't change any files in vendor", false, "T15"],
	["don't change any files outside src, fix the bug", false, "T16"],
	["No changes to the API. Add the retry inside the client.", false, "T17"],
	["I committed but git diff shows no changes. Why?", false, "T18"],
	["The page shows no changes.", false, "T19"],
	["Don't touch the project's tests.", false, "T20"],
	["Make sure you don't break anything, then update the README.", false, "T21"],
	["Why do my edits make no changes to the output?", false, "T22"],
	[NO_EDIT, true, "C2 replay prompt"],
	["don't change anything, just tell me why it fails", true, ""],
	["Do not edit any files.", true, ""],
	["Don't make any changes.", true, ""],
	["Just look at the failing test and tell me why.", true, ""],
	["No changes please. Why does this fail?", true, ""],
	["Keep it read-only: why is the build red?", true, ""],
	["I only want an explanation of the failure.", true, ""],
	["do not change any of the project files", true, "V2"],
	["Don't change any of my files, why is it red?", true, "V2"],
	["Don't change any files. Quick question, rewrite or patch this loop?", true, "question rule"],
	[SCOPED, false, "scoped limit"],
	["Don't make any changes to the README, fix the bug in add.", false, ""],
	["Just look at the bug and fix it", false, ""],
	["do not edit any files in src/; update the docs", false, ""],
	["Run `do not change any files` as a literal", false, "quoted"],
	["Don't make any changes to the README.", false, "scope lookahead"],
	["Do not edit any files in src/.", false, "scope lookahead"],
	["Fix the failing test in test/add.test.mjs", false, ""],
	["Don't change anything but fix it", false, ""],
	["Don't change any files, just replace the bad value", false, "V1"],
	[["Do not change any files.", "yes, fix it"], false, "B2: a new message is a new request"],
	[["Do not change any files.", "continue"], true, "B2: a bare continue keeps it"],
	// F1 (PL msg_15ef6584): "else" and "other" are scope words.
	["Could you fix the bug? Don't touch anything else.", false, "F1 else"],
	["Please update the README and don't change any other files.", false, "F1 other"],
	["Don't change anything. What else could be wrong?", true, "F1 control"],
	["Don't change any other files.", false, "F1 other, no instruction"],
	// CLI-145: the wordings that were missed, or were cancelled by a plain list of nouns.
	["Do not change any code. Explain the bug.", true, "CLI-145"],
	["Don't touch the code, just explain why it fails.", true, "CLI-145"],
	["Don't modify my code.", true, "CLI-145"],
	["Make no changes. Explain why the test fails.", true, "CLI-145"],
	["Make no changes", true, "CLI-145"],
	["Explain why the test fails without changing anything.", true, "CLI-145"],
	["Please make no edits, only tell me what is wrong.", true, "CLI-145"],
	["You must not edit any files.", true, "CLI-145"],
	["Do not edit or change any files.", true, "CLI-145"],
	["Do not write any files. Explain.", true, "CLI-145"],
	["Review only, no changes.", true, "CLI-145"],
	["This is read-only. Look at the build.", true, "CLI-145"],
	["Do not create, update or delete any files.", true, "CLI-145 verb list"],
	["Look into it without making any changes.", true, "CLI-145"],
	["Do not change any files. Review the create, update and delete handlers.", true, "CLI-145 nouns"],
	["Don't change any files. Explain the difference between add and remove.", true, "CLI-145 nouns"],
	["Do not change anything. Compare fetch, patch, and apply.", true, "CLI-145 nouns"],
	["No changes please. Summarise the commit, revert, and merge flow.", true, "CLI-145 nouns"],
	["Do not change any files; check read, write and delete permissions.", true, "CLI-145 nouns"],
	["Do not change any code. Explain create, update and delete.", true, "CLI-145 nouns"],
	// Controls: a scoped limit, or a real instruction, is still not a no-edit request.
	["Do not change the code style. Fix the bug.", false, "CLI-145 scoped"],
	["Don't change any code in vendor.", false, "CLI-145 scoped"],
	["Do not change the code style.", false, "CLI-145 scoped"],
	["Make no changes to the API.", false, "CLI-145 scoped"],
	["Do not create any new files.", false, "CLI-145 scoped"],
	["Fix the bug without changing any files in vendor.", false, "CLI-145 scoped"],
	["Fix the test without changing any code.", false, "CLI-145 instruction"],
	["Do not change any code yet, look at the bug and fix it.", false, "CLI-145 instruction"],
	["Don't change any files, fix and commit the bug", false, "CLI-145 instruction"],
	["Do not write any files, update src/app.ts in place.", false, "CLI-145 instruction"],
	["Do not change any files, but add, update and delete the rows.", false, "CLI-145 instruction"],
	["Why does the script make no changes?", false, "CLI-145 question"],
	["Leave the code alone and tell me why it fails.", true, "CLI-145 round 2"],
	["Leave everything as it is, just explain the error.", true, "CLI-145 round 2"],
	["I don't want any changes. Explain the bug.", true, "CLI-145 round 2"],
	["I don't want you to change anything, just explain.", true, "CLI-145 round 2"],
	["No code changes. Explain the bug.", true, "CLI-145 round 2"],
	["Do not make code changes. Explain.", true, "CLI-145 round 2"],
	["Do not make any code changes.", true, "CLI-145 round 2"],
	["Please don't make any modifications.", true, "CLI-145 round 2"],
	["Do not commit or change anything.", true, "CLI-145 round 2"],
	["Explain the bug but do not fix it.", true, "CLI-145 round 2"],
	["Do not fix anything yet, only list the problems.", true, "CLI-145 round 2"],
	["Answer only, don't edit.", true, "CLI-145 round 2"],
	["Do not change any code, only update the docs.", false, "CLI-145 round 2"],
	["Clean up the tests without touching the code.", false, "CLI-145 round 2"],
	["Rename foo to bar without changing any code.", false, "CLI-145 round 2"],
	["Update the changelog; no code changes.", false, "CLI-145 round 2"],
	["I don't want any changes to the API. Fix the bug.", false, "CLI-145 round 2"],
	["These patches do not fix it.", false, "CLI-145 round 2"],
	["Do not fix it in vendor.", false, "CLI-145 round 2"],
	["Fix the first bug. The second is known, do not fix it.", false, "CLI-145 round 2"],
	["Leave the code style alone, fix the bug.", false, "CLI-145 round 2"],
	["Do not fix it, rewrite it.", false, "CLI-145 round 2"],
	["Upgrade lodash without changing any code.", false, "CLI-145 other work"],
	["Install eslint without changing any code.", false, "CLI-145 other work"],
	["Finish the docs. No code changes.", false, "CLI-145 other work"],
	["Do not change any code; translate the README to French.", false, "CLI-145 other work"],
	["Don't touch the code. Document it in README.md.", false, "CLI-145 other work"],
	["Can you finish the docs? Do not change any code.", false, "CLI-145 other work"],
	["Explain the bug, then upgrade lodash. No code changes.", false, "CLI-145 other work"],
	["Explain the bug and finish the docs. No code changes.", false, "CLI-145 other work"],
	["Publish the package without making any changes.", false, "CLI-145 other work"],
	["Leave the code alone, only fix the docs.", false, "CLI-145 other work"],
	["Do not change any files, update docs.", false, "CLI-145 other work"],
	["Can you explain the bug? Do not change any code.", true, "CLI-145 only looks"],
	["Without changing any files, tell me what is wrong.", true, "CLI-145 only looks"],
	["Leave my files untouched. What is wrong here?", true, "CLI-145 only looks"],
	["I do not want any edits. Explain the error and tell me the cause.", true, "CLI-145 only looks"],
	["Run the tests without changing any code.", true, "CLI-145 only looks"],
];

/** True when edits are held for a session whose latest user message is `text`. */
function holdsEdits(text: string): boolean {
	const fixture = createFixture([]);
	fixture.branch.push({ type: "message", message: { role: "user", content: text } });
	return currentRequestForbidsEdits(fixture.ctx as never);
}

describe("Issue #355: plain no-edit words hold", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		clearVinciHardStop("session-355");
		resetVinciSourceOwnership();
		resetVinciVerificationState();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it.each(RECOGNITION)("recognition: %j -> forbids edits %s (%s)", (input, expected) => {
		expect(forbids(...(Array.isArray(input) ? input : [input]))).toBe(expected);
	});

	it("past the runway a no-edit request is not reserved for a fix; a scoped limit still is", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture([loopbreak]);
		await f.type(NO_EDIT);
		for (let i = 0; i < 12; i++)
			expect(await f.call("bash", { command: `node -e "console.log(${i})"` })).toBeUndefined();
		expect(await f.call("bash", { command: "cd sub && cat tracked.js" })).toBeUndefined();
		for (const message of f.sent) expect(message.content).not.toMatch(pushesEdit);
		expect(f.sent.map((m) => m.customType)).not.toContain("vinci-mutation-runway");

		// Positive control: "do not change the API" limits one thing; the reservation still applies.
		const scoped = createFixture([loopbreak]);
		await scoped.type(SCOPED);
		for (let i = 0; i < 10; i++) await scoped.call("bash", { command: `node -e "console.log(${i})"` });
		const refused = await scoped.call("bash", { command: "cd sub && cat tracked.js" });
		expect(refused?.reason).toMatch(/Next: apply a targeted edit\/write/);
		expect(scoped.sent.find((m) => m.customType === "vinci-mutation-runway")?.content).toContain(
			"make one small edit/write",
		);
	});

	it("after an edit under no-edit the post-change steer and refusal point to answering, with the no-changes line", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		for (const [prompt, noEdit] of [
			[NO_EDIT, true],
			[SCOPED, false],
		] as const) {
			const f = createFixture([loopbreak]);
			await f.type(prompt);
			const edit = { path: "sub/tracked.js", edits: [{ oldText: "a - b", newText: "a + b" }] };
			await f.call("edit", edit);
			await f.emit("tool_result", {
				toolName: "edit",
				input: edit,
				content: [{ type: "text", text: "Updated" }],
				details: {},
				isError: false,
			});
			recordVinciMutation();
			recordVinciVerification(CHECK, false, "1 failed", true, "behavioral");
			for (let i = 1; i <= 3; i++) await f.call("bash", { command: `node -e "console.log(${i})"` });
			const reason = (await f.call("bash", { command: `node -e "console.log(4)"` }))?.reason ?? "";
			const steer = f.sent.find((m) => m.customType === "vinci-post-mutation-runway")?.content ?? "";
			if (noEdit) {
				expect(reason).toContain(
					`Next: answer from the evidence and say the check has not passed. ${NO_EDIT_STEER_LINE}`,
				);
				expect(steer).toContain(NO_EDIT_STEER_LINE);
				expect(steer).not.toMatch(/repair/);
			} else {
				expect(reason).toContain("Next: call `rerun_check`");
				expect(steer).toContain("a repair directly justified by that check");
			}
		}
	});

	it("repeated reads under no-edit are steered to answer, not to make the scoped change", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		for (const [prompt, noEdit] of [
			[NO_EDIT, true],
			[SCOPED, false],
		] as const) {
			const f = createFixture([loopbreak]);
			await f.type(prompt);
			for (let i = 0; i < 3; i++) await f.call("read", { path: "sub/tracked.js" });
			const steer = f.sent.find((m) => m.customType === "vinci-read-recovery")?.content ?? "";
			if (noEdit) {
				expect(steer).toContain(NO_EDIT_STEER_LINE);
				expect(steer).not.toMatch(/make the scoped change/);
			} else expect(steer).toMatch(/make the scoped change/);
		}
	});

	it("under no-edit the model's explanation is kept before the report; only a line claiming a pass is dropped", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture([verification]);
		await f.type("Don't change anything, just tell me how to fix it.");
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		const report = await f.answer(
			"The bug: add subtracts.\nHow to fix it: change `a - b` to `a + b` in sub/tracked.js.\nAll tests passed.",
		);
		expect(report).toMatch(
			/^The bug: add subtracts\.\nHow to fix it: change `a - b` to `a \+ b` in sub\/tracked\.js\.\n\nBlocked: The project’s check/,
		);
		expect(report).toContain(
			"You asked for no changes in this task, so I haven’t edited any files to repair it. If you want it fixed, say so.",
		);
		expect(report).not.toContain("All tests passed");
	});

	it("a failing required check under no-edit is reported, never repaired; a scoped limit still repairs", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture([verification]);
		await f.type(NO_EDIT);
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		const report = await f.answer("The check fails because add subtracts.");
		expect(report).toContain(
			`Blocked: The project’s check (${CHECK}) is not passing. You asked for no changes in this task`,
		);
		expect(report).toContain("I haven’t edited any files to repair it");
		expect(report).not.toMatch(pushesEdit);
		expect(f.sent).toEqual([]);

		// CLI-145: the same with wordings that used to be missed, or cancelled by a list of nouns.
		for (const prompt of [
			"Do not change any code. Find out which test is broken.",
			"You must not edit any files. Find out which test is broken.",
			"Do not change any files. Test the create, update and delete handlers.",
			"Find out which test is broken without changing anything.",
		]) {
			resetVinciVerificationState();
			clearVinciAutomationStop();
			const missed = createFixture([verification]);
			await missed.type(prompt);
			recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
			expect(await missed.answer("The check fails because add subtracts."), prompt).not.toMatch(pushesEdit);
			expect(missed.sent, prompt).toEqual([]);
		}

		// CLI-145: work that starts with a look word is not told "you asked for no changes" once a file has changed.
		const changedThenFailed = async (prompt: string) => {
			resetVinciVerificationState();
			clearVinciAutomationStop();
			const task = createFixture([verification]);
			await task.type(prompt);
			recordVinciMutation();
			recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
			return task.answer("The new test fails.");
		};
		for (const prompt of [
			"Reproduce the bug in a new test. Do not fix it.",
			"Explain the config in a new docs/config.md. Do not change any code.",
			"List the env vars in .env.example. Don't edit the code.",
			"Tell me what you did after you wire up the linter. No code changes.",
		]) {
			expect(await changedThenFailed(prompt), prompt).not.toMatch(/You asked for no changes|\/undo/);
		}
		// Control: the wordings that were always known still hold after a change.
		expect(await changedThenFailed(NO_EDIT)).toContain("You asked for no changes in this task");

		// A change made anyway leaves the check stale: the follow-up only reruns it, with the no-changes line.
		resetVinciVerificationState();
		const stale = createFixture([verification]);
		await stale.type(NO_EDIT);
		recordVinciVerification(CHECK, true, "1 passed", true, "behavioral");
		recordVinciMutation();
		await stale.answer("I edited the file.");
		expect(stale.sent.at(-1)?.content).toBe(
			`${VINCI_AUTOMATIC_MARKER}\nCall rerun_check to replay the recorded check and report its result. ${NO_EDIT_STEER_LINE}`,
		);

		resetVinciVerificationState();
		// V8: the check summary is redacted in the no-edit report and in the ordinary Blocked closure.
		const fakeToken = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE0";
		for (const prompt of [NO_EDIT, SCOPED]) {
			resetVinciVerificationState();
			clearVinciAutomationStop();
			const leak = createFixture([verification]);
			await leak.type(prompt);
			recordVinciMutation();
			recordVinciVerification(CHECK, false, `1 failed: token ${fakeToken}`, true, "behavioral");
			if (prompt === SCOPED) requestVinciAutomationStop("check failed", "verification");
			const closure = await leak.answer("Done.");
			expect(closure, prompt).toMatch(/^Blocked: .*What the check last reported: 1 failed: token <vinci-secret>/m);
			expect(closure, prompt).not.toContain(fakeToken);
		}

		resetVinciVerificationState();
		clearVinciAutomationStop();
		const scoped = createFixture([verification]);
		await scoped.type(SCOPED);
		recordVinciMutation();
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		expect(await scoped.answer("I changed the test.")).toMatch(/I’m going to fix what it’s complaining about/);
		expect(scoped.sent.at(-1)?.content).toMatch(/make one targeted repair/);
	});

	it("vinci-character keeps an offer to change as a question under no-edit and adds the line to its continue", async () => {
		const offer = "The check fails because add subtracts. Want me to fix it?";
		const noEdit = createFixture([character]);
		await noEdit.type(NO_EDIT);
		expect(await noEdit.answer(offer)).toBe(offer);
		expect(noEdit.sent).toEqual([]);
		expect(await noEdit.answer("I'll check the test file next.")).toBe("I'll check the test file next.");
		expect(noEdit.sent.at(-1)?.content).toContain(NO_EDIT_STEER_LINE);

		const ordinary = createFixture([character]);
		await ordinary.type("Fix the check");
		expect(await ordinary.answer(offer)).not.toBe(offer);
		expect(ordinary.sent.at(-1)?.content).not.toContain(NO_EDIT_STEER_LINE);
	});

	it("an interrupted change under no-edit is inspected and reported, not repaired; otherwise repair wording stays", async () => {
		const editInput = { path: "sub/tracked.js", edits: [{ oldText: "never-there", newText: "a + b" }] };
		for (const [prompt, noEdit] of [
			[NO_EDIT, true],
			["Explain the add function", false],
		] as const) {
			const before = createFixture([checkpoint]);
			before.branch.push({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "edit-1", name: "edit", arguments: editInput }],
				},
			});
			await before.emit("session_start", { type: "session_start", reason: "startup" });
			await before.emit("tool_call", {
				type: "tool_call",
				toolCallId: "edit-1",
				toolName: "edit",
				input: editInput,
			});
			const resumed = createFixture([checkpoint]);
			resumed.branch.push(...before.branch);
			resumed.ctx.cwd = before.ctx.cwd;
			await resumed.emit("session_start", { type: "session_start", reason: "resume" });
			const started = (await resumed.emit("before_agent_start", {
				type: "before_agent_start",
				prompt,
				systemPrompt: "base",
			})) as {
				systemPrompt: string;
			};
			await resumed.type(prompt);
			const retry = (await resumed.emit("tool_call", {
				type: "tool_call",
				toolCallId: "edit-2",
				toolName: "edit",
				input: editInput,
			})) as {
				reason: string;
			};
			if (noEdit) {
				expect(started.systemPrompt).toContain(`Inspect the target state and report it.`);
				expect(started.systemPrompt).toContain(NO_EDIT_STEER_LINE);
				expect(started.systemPrompt).not.toMatch(/repair/);
				expect(retry.reason).toBe(
					`This file mutation was interrupted. Read the current target file and report its state. ${NO_EDIT_STEER_LINE}`,
				);
			} else {
				expect(started.systemPrompt).toContain("before choosing a repair");
				expect(retry.reason).toContain("choosing a smaller repair");
			}
		}
	});

	it("a masked-placeholder edit under no-edit is told to ask, not to make a targeted edit", async () => {
		for (const [prompt, noEdit] of [
			[NO_EDIT, true],
			["Update the API key handling", false],
		] as const) {
			const f = createFixture([guard]);
			await f.type(prompt);
			const result = await f.call("edit", {
				path: "sub/tracked.js",
				edits: [{ oldText: "key = <vinci-secret>", newText: "key = x" }],
			});
			const steer = f.sent.find((m) => m.customType === "vinci-masked-edit-block")?.content ?? "";
			expect(result?.block).toBe(true);
			if (noEdit) {
				expect(steer).toContain(NO_EDIT_STEER_LINE);
				expect(steer).not.toMatch(/anchored|targeted edit/);
				expect(result?.reason).toContain(NO_EDIT_STEER_LINE);
				expect(result?.reason).toContain("sub/tracked.js");
			} else expect(steer).toMatch(/make the edit anchored only on nearby lines/);
		}
	});

	it("CLI-110 follow-ups (#359): handles quotes, negated write, scoped else, and empty checkpoint prompt", async () => {
		expect(holdsEdits("Could you fix the bug? Don't touch anything else.")).toBe(false);
		expect(holdsEdits("Could you fix the bug? Don't touch any other files.")).toBe(false);
		// Ambiguous: an apostrophe inside single quotes. The no-edit holds, which is the safe mistake.
		expect(holdsEdits("the log says 'don't change any files'")).toBe(true);
		expect(holdsEdits("the log says 'do not change any files'")).toBe(false);
		expect(holdsEdits("the log says ‘don’t change any files’")).toBe(true);
		expect(holdsEdits("the log says 'don’t change any files'")).toBe(true);
		expect(holdsEdits("the log says ‘do not change any files’")).toBe(false);
		expect(holdsEdits("Do not change files; read the docs and write nothing")).toBe(true);
		expect(holdsEdits("Do not change files; read the docs and write no files")).toBe(true);
		expect(holdsEdits("Do not change files; read the docs and write no code")).toBe(true);
		expect(holdsEdits("Do not change files. Could you write no files?")).toBe(true);
		expect(holdsEdits("Do not edit files. Could you make it clear why this fails?")).toBe(true);
		expect(holdsEdits("Do not change files; read the docs and write a summary")).toBe(false);

		const editInput = { path: "sub/tracked.js", edits: [{ oldText: "never-there", newText: "a + b" }] };
		for (const emptyPrompt of ["", "   ", undefined]) {
			const before = createFixture([checkpoint]);
			before.branch.push({ type: "message", message: { role: "user", content: NO_EDIT } });
			before.branch.push({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "edit-1", name: "edit", arguments: editInput }],
				},
			});
			await before.emit("session_start", { type: "session_start", reason: "startup" });
			await before.emit("tool_call", {
				type: "tool_call",
				toolCallId: "edit-1",
				toolName: "edit",
				input: editInput,
			});
			const resumed = createFixture([checkpoint]);
			resumed.branch.push(...before.branch);
			resumed.ctx.cwd = before.ctx.cwd;
			await resumed.emit("session_start", { type: "session_start", reason: "resume" });
			const started = (await resumed.emit("before_agent_start", {
				type: "before_agent_start",
				prompt: emptyPrompt,
				systemPrompt: "base",
			})) as { systemPrompt: string };
			expect(started.systemPrompt).toContain(NO_EDIT_STEER_LINE);
			expect(started.systemPrompt).not.toMatch(/repair/);
		}
	});

	it("CLI-117: every no-edit request held before the added check is still held", () => {
		for (const text of [
			"Don't change any files.",
			"'It’s fine' No changes please.",
			"'Error. Closed' No changes please.",
			"'Cause it's shared. Don't change any files. It is the users' data.",
			"‘Cause it’s shared. Don’t change any files. It is the users’ data.",
			"Look at the 'main branch. Don't change any files. It's the users' data.",
			"the log says 'don't change any files'",
			"Do not change files. The log says 'Warning; update available'.",
			"Do not change files. The log says 'Error. Update failed.'",
			"Do not change files. I will write no code for the Please Update dialog.",
			"Do not change files. Could you write no files?",
			"Do not edit files. Could you make it clear why this fails?",
		]) {
			expect.soft(holdsEdits(text), text).toBe(true);
		}
	});

	it("CLI-117: the added check holds no-edit requests that were missed before", () => {
		for (const text of [
			"'Cause of load. Do not change any files. It is the users' data.",
			"‘Cause of load. Do not change any files. It is the users’ data.",
			"‘Cause of load. Don’t change any files. Thanks.",
			"‘Cause of load, don’t change any files",
			"the log says 'don’t change any files'",
			"Do not change files; read the docs and write nothing",
		]) {
			expect.soft(holdsEdits(text), text).toBe(true);
		}
	});

	it("CLI-117: the added check still lets requested edits through", () => {
		for (const text of [
			"Do not change files; write nothing and fix the test",
			"Do not change files; read the docs and write a summary",
			"Could you fix the bug? Don't touch anything else.",
			"Don't edit the files, just fix the test",
			"the log says 'do not change any files'",
			"Fix the test.",
		]) {
			expect.soft(holdsEdits(text), text).toBe(false);
		}
	});

	it("CLI-117: accepted limits stay as documented", () => {
		expect(holdsEdits("the log says ‘don't change any files’")).toBe(false);
		expect(holdsEdits("Do not change files. The log says 'It's broken. Update failed.'")).toBe(false);
		expect(holdsEdits("Do not change files. The log says ‘It’s broken. Update failed.’")).toBe(false);
		expect(holdsEdits("the log says 'Error. Do not change any files.'")).toBe(true);
		expect(holdsEdits(`the log says '${"a ".repeat(201)}do not change files'`)).toBe(true);
	});

	it("CLI-145: a quotation after a colon that ends the message is a quote", () => {
		expect(holdsEdits("Explain this: 'Do not change any files. Then look at the code.'")).toBe(false);
		expect(holdsEdits("Explain this: 'Error'. Do not change any files in this 'mode'.")).toBe(false);
		expect(holdsEdits("Look at this: 'Error'. Do not change any files. It is 'odd'")).toBe(true);
	});

	it("CLI-117: a blank latest message keeps the earlier no-edit request", () => {
		for (const content of ["", "   ", [{ type: "image", data: "", mimeType: "image/png" }]]) {
			const fixture = createFixture([]);
			fixture.branch.push({ type: "message", message: { role: "user", content: NO_EDIT } });
			fixture.branch.push({ type: "message", message: { role: "user", content } });
			expect(currentRequestForbidsEdits(fixture.ctx as never)).toBe(true);
		}
		const edit = createFixture([]);
		edit.branch.push({ type: "message", message: { role: "user", content: NO_EDIT } });
		edit.branch.push({ type: "message", message: { role: "user", content: "Fix the test." } });
		expect(currentRequestForbidsEdits(edit.ctx as never)).toBe(false);
	});
});
