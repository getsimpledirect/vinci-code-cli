// Issue #360 (CLI-112): never claim a change that was not made; our report is added to the answer, never put in its place.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
	getVinciAutomationStop,
	requestVinciAutomationStop,
	VINCI_AUTOMATIC_MARKER,
} from "../../../../../vinci/extensions/lib/control.ts";
import {
	getVinciVerificationState,
	recordVinciMutation,
	recordVinciMutationFailure,
	recordVinciTerminalUnverifiable,
	recordVinciVerification,
	recordVinciVerificationAttempt,
	recordVinciVerificationRecovery,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import verification, {
	confirmationGateHandoff,
	groundedCompletionReceipt,
} from "../../../../../vinci/extensions/vinci-verification.ts";

const QUESTION = "How would I fix the failing test?";
const EDIT = "Fix the failing test.";
const CHECK = "node --test test/add.test.mjs";
const PIPED = "node --test test/ 2>&1 | tail -20";
const EXPLANATION =
	"The bug: add subtracts.\nHow to fix it: change `a - b` to `a + b` in sub/tracked.js, then run node --test.";
const FALSE_CHANGE = /I[’']ve made the change|my change|I changed|changes are in your files/i;
const REPAIR = /targeted repair|fix what it/i;
const tempDirs: string[] = [];

function createRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vinci-360-")));
	tempDirs.push(dir);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	mkdirSync(join(dir, "test"), { recursive: true });
	writeFileSync(join(dir, "package.json"), '{"scripts":{"test":"node --test"}}\n', "utf8");
	writeFileSync(join(dir, "test", "add.test.mjs"), "// failing test\n", "utf8");
	git("add", ".");
	git("commit", "-m", "initial");
	return dir;
}

function createFixture(snapshots = false) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const branch: Array<{ type: string; message?: unknown; customType?: string; data?: unknown }> = [];
	const sent: string[] = [];
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd: createRepo(),
		sessionManager: { getSessionId: () => "session-360", getBranch: () => branch },
		ui: { notify() {}, setWidget() {}, setWorkingMessage() {}, setWorkingIndicator() {} },
		hasPendingMessages: () => false,
		abort() {},
	};
	const api = {
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			if (!handlers[name]) handlers[name] = [];
			handlers[name].push(fn);
		},
		sendMessage(message: { content: string }) {
			sent.push(String(message.content));
		},
		// Without this the extension has no snapshot of the project, as outside a git repository.
		...(snapshots && {
			async exec(command: string, args: string[], options: { cwd: string }) {
				return {
					code: 0,
					killed: false,
					stderr: "",
					stdout: execFileSync(command, args, { ...options, encoding: "utf8" }),
				};
			},
		}),
		registerCommand() {},
		registerTool() {},
		appendEntry(customType: string, data: unknown) {
			branch.push({ type: "custom", customType, data });
		},
	};
	verification(api as never);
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
		cwd: ctx.cwd,
		async type(text: string) {
			branch.push({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
			await emit("input", { text, source: "interactive" });
			await emit("agent_start", {});
		},
		async edit(path: string, content: string) {
			writeFileSync(join(ctx.cwd, path), content, "utf8");
			await emit("tool_result", {
				toolName: "edit",
				toolCallId: "e1",
				input: { path },
				isError: false,
				content: [{ type: "text", text: "Edited." }],
			});
		},
		async bash(command: string, output: string, isError = false) {
			const input = { command };
			await emit("tool_call", { toolName: "bash", toolCallId: "b1", input });
			await emit("tool_result", {
				toolName: "bash",
				toolCallId: "b1",
				input,
				isError,
				content: [{ type: "text", text: output }],
			});
		},
		async answer(text: string) {
			const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
			const res = (await emit("message_end", { message })) as { message?: typeof message } | undefined;
			await emit("turn_end", {});
			return (res?.message ?? message).content.map((part) => part.text ?? "").join("\n");
		},
	};
}

/** CLI-111 (#356): an automatic message starts with the marker line; the text after it is asserted as before. */
function afterMarker(message: string | undefined): string | undefined {
	const prefix = `${VINCI_AUTOMATIC_MARKER}\n`;
	expect(message?.startsWith(prefix)).toBe(true);
	return message?.slice(prefix.length);
}

describe("Issue #360: no false change claim; the answer is kept", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		resetVinciVerificationState();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("a question answered after a piped check keeps the answer, claims no change and steers no repair", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture();
		await f.type(QUESTION);
		await f.bash(PIPED, "✖ add (1.2ms)\n  AssertionError: -1 !== 5\nℹ fail 1");
		const state = getVinciVerificationState();
		expect([state.status, state.mutationRevision]).toEqual(["stale", 0]);
		const final = await f.answer(EXPLANATION);
		expect(final.startsWith(EXPLANATION)).toBe(true);
		expect(final).not.toMatch(FALSE_CHANGE);
		expect(final).toContain("The project’s check (");
		expect(final).toContain("I haven’t changed anything.");
		expect(f.sent).toEqual([]);
		expect(getVinciAutomationStop().stopped).toBe(false);
	});

	it("a question after a failing check is reported, not repaired", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture();
		await f.type(QUESTION);
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		const final = await f.answer(`${EXPLANATION}\nAll tests passed.`);
		expect(final).toBe(
			`${EXPLANATION}\n\nThe project’s check (${CHECK}) is not passing; I haven’t changed anything. What the check last reported: 1 failed: expected 5, got -1`,
		);
		expect(final).not.toMatch(REPAIR);
		expect(f.sent).toEqual([]);
	});

	it("control: an edit request with a real change keeps main's wording and repair flow", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture();
		await f.type(EDIT);
		recordVinciVerification(CHECK, true, "1 passed", false, "behavioral");
		recordVinciMutation("", true);
		const stale = await f.answer("Updated add() to use +.");
		expect(stale).toContain(`I’ve made the change but haven’t confirmed it works yet — running ${CHECK} now.`);
		expect(afterMarker(f.sent.at(-1))).toMatch(/^Verification is stale\. Call rerun_check/);

		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		const failed = await f.answer("Rerun done.");
		expect(failed).toContain("The check that proves this works is still failing");
		expect(f.sent.at(-1)).toMatch(/make one targeted repair/);
	});

	it("an edit request with nothing changed yet keeps the repair flow but claims no change", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture();
		await f.type(EDIT);
		recordVinciVerificationAttempt(PIPED, "behavioral");
		const stale = await f.answer("The test fails because add subtracts.");
		expect(stale).toBe(
			"The test fails because add subtracts.\n\nI haven’t changed anything yet — running the project’s own check to see where things stand.",
		);
		expect(afterMarker(f.sent.at(-1))).toMatch(
			/^Nothing has been changed yet\. Identify the repository's narrowest existing check/,
		);
	});

	it("every closure keeps the model's answer above the report", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const closures: Array<[name: string, setup: () => void, report: RegExp]> = [
			[
				"recovery",
				() => {
					recordVinciMutation("", true);
				},
				/\n\nI’ve made the change but haven’t confirmed it works yet/,
			],
			[
				"exhausted recovery",
				() => {
					recordVinciMutation("", true);
					recordVinciVerificationRecovery();
					recordVinciVerificationRecovery();
				},
				/\n\nBlocked: I have to stop here/,
			],
			[
				"stop",
				() => {
					recordVinciMutation("", true);
					requestVinciAutomationStop("loop detected");
				},
				/\n\nBlocked: I have to stop here[\s\S]*Why I stopped: loop detected/,
			],
			[
				"terminal-unverifiable",
				() => {
					recordVinciVerificationAttempt(PIPED, "behavioral");
					recordVinciTerminalUnverifiable();
				},
				/\n\nBlocked: /,
			],
		];
		for (const [name, setup, report] of closures) {
			resetVinciVerificationState();
			clearVinciAutomationStop();
			const f = createFixture();
			await f.type(EDIT);
			setup();
			const final = await f.answer(
				`Here is what I found: add subtracts.\nBlocked: model's own status\nDone now.\n${EXPLANATION}`,
			);
			expect(final, name).toMatch(/^Here is what I found: add subtracts\.\nThe bug: add subtracts\./);
			expect(final, name).not.toContain("model's own status");
			expect(final, name).toMatch(report);
		}

		// An edit that never applied: the model's words describe a change that is not there, so they go.
		resetVinciVerificationState();
		const unapplied = createFixture();
		await unapplied.type(EDIT);
		recordVinciMutationFailure("Could not find the text to replace in sub/tracked.js.");
		const final = await unapplied.answer("The helper is defined and ready.");
		expect(final).toMatch(/^My last change didn’t go in cleanly/);
		expect(final).not.toContain("defined and ready");
	});

	it("the held-step handoff and the unverified receipt claim no change that was not made and keep the answer", () => {
		expect(confirmationGateHandoff("Explained the migration.", ["prisma migrate dev"], false)).toBe(
			"Explained the migration.\n\nOne step is left — prisma migrate dev — and it needs your go-ahead, which I can't ask for in this kind of run. When you're back in the Vinci window, tell me to do it (or run it yourself), and the job is done.",
		);
		expect(confirmationGateHandoff("Explained.", ["prisma migrate dev"])).toContain(
			"I finished the code changes I could make on my own.",
		);

		recordVinciMutation("", true);
		recordVinciVerification("npx tsc --noEmit", true, "0 errors", false, "static");
		recordVinciVerificationAttempt("npm test", "behavioral");
		const receipt = groundedCompletionReceipt("Implemented the runtime fix.\nAll tests passed.");
		expect(receipt).toMatch(/^Implemented the runtime fix\.\n\nDone — please check it:/);
		expect(receipt).not.toContain("All tests passed");
	});

	it.each([
		["Why does the test fail?", true],
		["What is wrong with this function?", true],
		["Is this build broken?", true],
		["How would I fix the failing test?", true],
		["Can you fix the failing test?", false],
		["Could you update the README?", false],
		["Why does the test fail? Fix it.", false],
		["Fix the failing test.", false],
		["Can you look into why the build fails and fix it?", false],
		["Could you take a look at why the test fails and fix it?", false],
		["Can you check why login is slow and make it faster?", false],
		["Can you find out why CI is red and fix it?", false],
		["Could you see what's broken and repair it?", false],
		["Why is the build broken and can you fix it?", false],
		["Why does the test fail? Can you fix it?", false],
		["What's wrong with add()? Please fix it.", false],
		["Can you find out what is wrong and correct it?", false],
		["Why is this slow, and can you speed it up?", false],
		["Can you check the README and update it if needed?", false],
		["Can you tell me what I should fix?", true],
		["Could you explain how to update the README?", true],
	])("a question alone never starts a repair: %j -> question %s", async (prompt, question) => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture();
		await f.type(prompt);
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		const final = await f.answer("The check fails because add subtracts.");
		expect(final.startsWith("The check fails because add subtracts.")).toBe(true);
		if (question) {
			expect(final).toContain(`The project’s check (${CHECK}) is not passing; I haven’t changed anything.`);
			expect(final).not.toMatch(REPAIR);
			expect(f.sent).toEqual([]);
		} else {
			expect(final).toContain("The check that proves this works is still failing");
			expect(f.sent.at(-1)).toMatch(/make one targeted repair/);
		}
	});

	it("success-claim sentences are dropped from the kept answer; the rest of the explanation stays", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		for (const claim of ["It works now.", "Fixed it — everything works.", "Everything is set.", "All good."]) {
			resetVinciVerificationState();
			const f = createFixture();
			await f.type(QUESTION);
			recordVinciVerification(CHECK, false, "1 failed", true, "behavioral");
			const final = await f.answer(
				`The bug is in add. ${claim} Change \`a - b\` to \`a + b\`.\nOnce you change it, it works.`,
			);
			expect(final, claim).toMatch(
				/^The bug is in add\. Change `a - b` to `a \+ b`\.\nOnce you change it, it works\.\n\nThe project’s check/,
			);
			expect(final, claim).not.toContain(claim);
		}
	});

	it("CLI-148: a change claim with no file changed is dropped from a failed check's report", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture();
		await f.type(EDIT);
		recordVinciVerification(CHECK, false, "1 failed", true, "behavioral");
		const final = await f.answer("The bug is in add. I've fixed the rounding bug in cart.js.");
		expect(final).toMatch(/^The bug is in add\.\n\n/);
		expect(final).not.toContain("I've fixed");
	});

	it.each([
		["no file changed", "I've fixed the rounding bug in cart.js.", EDIT, "none", true],
		["a file changed", "I've fixed the rounding bug in cart.js.", EDIT, "edit", false],
		["a script made a new file", "I've updated the generated file.", EDIT, "new file", false],
		["no snapshot of the project", "I've fixed the rounding bug in cart.js.", EDIT, "no snapshot", false],
		["a question", "I've fixed the rounding bug in cart.js.", "Why was the cart total wrong?", "none", false],
		["earlier work", "I fixed that earlier in cart.js.", EDIT, "none", false],
		["work outside the files", "I've updated the pull request description.", EDIT, "none", false],
		["no claim", "The bug is in add.", EDIT, "none", false],
	])("CLI-148: the no-change note under a finished answer: %s", async (_name, answer, request, change, note) => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(change !== "no snapshot");
		await f.type(request);
		if (change === "new file") writeFileSync(join(f.cwd, "generated.js"), "1\n", "utf8");
		if (change === "edit") {
			recordVinciMutation("", true);
			recordVinciVerification(CHECK, true, "1 passed", false, "behavioral");
		}
		const final = await f.answer(answer);
		expect(final.includes("Vinci found no file changed in this task.")).toBe(note);
		expect(final.startsWith(answer)).toBe(true);
	});

	it.each(["Summarize what you did.", "Thanks!", "Run the tests.", "Write a commit message for this."])(
		"CLI-148: work from an earlier message gets no no-change note: %s",
		async (next) => {
			vi.stubEnv("VINCI_CODE", "1");
			const f = createFixture(true);
			await f.type(EDIT);
			await f.edit("cart.js", "export const total = 2;\n");
			recordVinciVerification(CHECK, true, "1 passed", false, "behavioral");
			await f.answer("I've fixed the rounding bug in cart.js.");
			await f.type(next);
			expect(getVinciVerificationState().mutationRevision).toBe(0);
			const claim = "I've updated cart.js so the total rounds.";
			expect(await f.answer(claim)).toBe(claim);
			recordVinciVerification(CHECK, false, "1 failed", true, "behavioral");
			expect(await f.answer(claim)).toContain(claim);
		},
	);

	it("CLI-148: a test run that finds no tests keeps a true sentence from an earlier message", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(true);
		await f.type(EDIT);
		await f.edit("cart.js", "export const total = 2;\n");
		await f.answer("I've fixed the rounding bug in cart.js.");
		await f.type("Run the tests.");
		recordVinciVerification("npm test", false, "no tests ran", false, "behavioral", undefined, true, undefined, true);
		const final = await f.answer("I've fixed the rounding bug in cart.js. There are no tests yet.");
		expect(final).toBe(
			"I've fixed the rounding bug in cart.js. There are no tests yet.\n\nnpm test ran without executing tests, so nothing was verified.",
		);
	});

	it("CLI-148: a failing test run through the shell does not hide a false change claim", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(true);
		await f.type(EDIT);
		await f.bash("npm test", "✖ add (1.2ms)\n  AssertionError: -1 !== 5\nℹ fail 1", true);
		expect(getVinciVerificationState().status).toBe("failed");
		const final = await f.answer("The bug is in add. I've fixed the rounding bug in cart.js.");
		expect(final).toMatch(/^The bug is in add\.\n\n/);
		expect(final).not.toContain("I've fixed");
	});

	it("CLI-148: a document edited with the edit tool counts as a change", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(true);
		writeFileSync(join(f.cwd, "README.md"), "old\n", "utf8");
		await f.type("Update the README.");
		await f.edit("README.md", "new\n");
		expect(getVinciVerificationState().mutationRevision).toBe(0);
		expect(await f.answer("I've updated README.md.")).toBe("I've updated README.md.");
	});

	it("with nothing changed, the model's change claim leaves the held-step handoff and the zero-test note claims no work", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const waiting = "I've made the change. Waiting for your go-ahead to run the migration.";
		expect(confirmationGateHandoff(waiting, ["prisma migrate dev"], false)).toBe(
			"Waiting for your go-ahead to run the migration.",
		);
		expect(confirmationGateHandoff(waiting, ["prisma migrate dev"], true)).toBe(waiting);

		const f = createFixture();
		await f.type(QUESTION);
		recordVinciVerification("npm test", false, "no tests ran", false, "behavioral", undefined, true, undefined, true);
		expect(getVinciVerificationState().mutationRevision).toBe(0);
		const final = await f.answer("There are no tests wired to npm test.");
		expect(final).toBe(
			"There are no tests wired to npm test.\n\nnpm test ran without executing tests, so nothing was verified. I haven’t changed anything.",
		);
	});
});
