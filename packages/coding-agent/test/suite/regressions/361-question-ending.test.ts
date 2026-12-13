// Issue #361 (CLI-113): a good answer to a question does not end "! Stopped — needs you".
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
	getVinciAutomationStop,
	getVinciQuestionAnswered,
	setVinciQuestionAnswered,
} from "../../../../../vinci/extensions/lib/control.ts";
import { requestIsQuestionOnly } from "../../../../../vinci/extensions/lib/grader.ts";
import { VINCI_ADVISORY_REFUSAL } from "../../../../../vinci/extensions/lib/required-operations.ts";
import {
	classifyVinciLocalTaskState,
	getVinciTaskOutcome,
	setVinciTaskOutcome,
} from "../../../../../vinci/extensions/lib/task-outcome.ts";
import { resetVinciUiState } from "../../../../../vinci/extensions/lib/ui-state.ts";
import {
	getVinciVerificationState,
	recordVinciVerification,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import character from "../../../../../vinci/extensions/vinci-character.ts";
import receipt from "../../../../../vinci/extensions/vinci-receipt.ts";
import scope from "../../../../../vinci/extensions/vinci-scope.ts";
import verification from "../../../../../vinci/extensions/vinci-verification.ts";
import { printModeExitCode } from "../../../src/modes/print-mode.ts";

const CHECK = "node --test test/add.test.mjs";
const ANSWER = "The test fails because add subtracts. Change `a - b` to `a + b` in sub/tracked.js.";
const ADVISORY = "The user asked for an explanation, audit, plan, or recommendation—not an implementation.";
const tempDirs: string[] = [];
let sequence = 0;

function createRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vinci-361-")));
	tempDirs.push(dir);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	mkdirSync(join(dir, "sub"), { recursive: true });
	writeFileSync(join(dir, "sub", "tracked.js"), "export const add = (a, b) => a - b;\n", "utf8");
	writeFileSync(join(dir, "package.json"), '{"scripts":{"test":"node --test"}}\n', "utf8");
	git("add", ".");
	git("commit", "-m", "initial");
	return dir;
}

type Part = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };
type Message = { role: string; content: Part[]; stopReason?: string; [key: string]: unknown };
const assistant = (content: Part[]): Message => ({
	role: "assistant",
	provider: "vinci",
	model: "vinci-fort",
	stopReason: "stop",
	timestamp: ++sequence,
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.001 } },
	content,
});

function createFixture(extensions: Array<(api: never) => void>) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const branch: Array<{ type: string; message?: unknown; customType?: string; data?: unknown }> = [];
	const sent: Array<{ customType: string; content: string }> = [];
	const run: Message[] = [];
	let exitHint: number | undefined;
	const ctx = {
		hasUI: false,
		mode: "print",
		cwd: createRepo(),
		getContextUsage: () => ({ percent: 0, tokens: 0 }),
		declareHeadlessExitHint(value: number) {
			exitHint = value;
		},
		sessionManager: { getSessionId: () => "session-361", getBranch: () => branch },
		ui: {
			notify() {},
			setWidget() {},
			setStatus() {},
			setTitle() {},
			setFooter() {},
			setWorkingVisible() {},
			setWorkingMessage() {},
			setWorkingIndicator() {},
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
		appendEntry(customType: string, data: unknown) {
			branch.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) });
		},
		async exec() {
			return { stdout: "", stderr: "", exitCode: 0, code: 0 };
		},
	};
	for (const extension of extensions) extension(api as never);
	const emit = async (name: string, event: object) => {
		let last: unknown;
		for (const fn of handlers[name] ?? []) {
			const res = await fn({ type: name, ...event }, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};
	return {
		sent,
		get exitHint() {
			return exitHint;
		},
		async type(text: string) {
			const user = { role: "user", content: [{ type: "text", text }], timestamp: ++sequence };
			branch.push({ type: "message", message: user });
			run.push(user as Message);
			await emit("input", { text, source: "interactive" });
			await emit("before_agent_start", { prompt: text, systemPrompt: "base" });
			await emit("agent_start", {});
		},
		/** A tool call the extensions see; a refusal becomes the session's blocked tool result. */
		async call(id: string, toolName: string, input: Record<string, unknown>, refusal?: string, failure?: string) {
			run.push(assistant([{ type: "toolCall", id, name: toolName, arguments: input }]));
			const res = (await emit("tool_call", { toolName, toolCallId: id, input })) as
				| { block?: boolean; reason?: string }
				| undefined;
			const text = res?.block ? (res.reason ?? "") : (refusal ?? failure ?? "Successfully replaced text.");
			const details = res?.block || refusal ? { vinciBlocked: true } : {};
			const isError = Boolean(res?.block || refusal || failure);
			await emit("tool_result", {
				toolName,
				toolCallId: id,
				input,
				isError,
				content: [{ type: "text", text }],
				details,
			});
			run.push({
				role: "toolResult",
				toolCallId: id,
				toolName,
				isError,
				details,
				content: [{ type: "text", text }],
			});
			return res;
		},
		async answer(text: string) {
			const message = assistant([{ type: "text", text }]);
			const res = (await emit("message_end", { message })) as { message?: Message } | undefined;
			const final = res?.message ?? message;
			run.push(final);
			await emit("turn_end", {});
			await emit("agent_end", { messages: run });
			return final.content.map((part) => part.text ?? "").join("\n");
		},
		exitCode(submitted: string) {
			return printModeExitCode({
				mode: "text",
				lastMessage: run.at(-1),
				submitted: [submitted],
				headlessExitHint: exitHint,
			}).exitCode;
		},
	};
}

describe("Issue #361: a good answer to a question does not end Stopped", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		setVinciQuestionAnswered("");
		resetVinciVerificationState();
		resetVinciUiState();
		setVinciTaskOutcome(undefined);
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("a question whose edit scope refused ends answered, with the check line, and exits 0", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const prompt = "Why does the test fail?";
		const f = createFixture([verification, receipt, scope]);
		await f.type(prompt);
		const refused = await f.call("e1", "edit", {
			path: "sub/tracked.js",
			edits: [{ oldText: "a - b", newText: "a + b" }],
		});
		expect(refused?.reason).toBe(VINCI_ADVISORY_REFUSAL);
		expect(refused?.reason?.startsWith(ADVISORY)).toBe(true);
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		const final = await f.answer(ANSWER);
		expect(final).toContain(ANSWER);
		expect(final).toContain(`The project’s check (${CHECK}) is not passing; I haven’t changed anything.`);
		expect(getVinciTaskOutcome()?.state).toBe("DONE");
		expect(getVinciAutomationStop().stopped).toBe(false);
		expect(f.exitHint).toBeUndefined();
		expect(f.exitCode(prompt)).toBe(0);
	});

	it.each([
		[
			"scope refusal for another reason",
			"edit",
			{ path: "node_modules/x/index.js", edits: [] },
			undefined,
			undefined,
		],
		[
			"guard refusal",
			"bash",
			{ command: "rm -rf build" },
			"Blocked: this command deletes files the task needs.",
			undefined,
		],
		[
			"failed edit",
			"edit",
			{ path: "sub/tracked.js", edits: [] },
			undefined,
			"Could not find the exact text in sub/tracked.js.",
		],
	] as const)("control: in an edit task a %s still blocks, exit 3", async (_name, tool, input, refusal, failure) => {
		vi.stubEnv("VINCI_CODE", "1");
		const prompt = "Fix the failing test.";
		const f = createFixture([verification, receipt, scope]);
		await f.type(prompt);
		await f.call("e1", tool, input as Record<string, unknown>, refusal, failure);
		await f.answer("I could not make the change.");
		expect(getVinciTaskOutcome()?.state).toBe("BLOCKED");
		expect(f.exitHint).toBe(3);
		expect(f.exitCode(prompt)).toBe(3);
	});

	it("vinci-character does not auto-continue on an edit offer in a question task", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const offer = `${ANSWER} Want me to apply this fix?`;
		const question = createFixture([verification, character]);
		await question.type("Why does the test fail?");
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		const final = await question.answer(offer);
		expect(final).toContain("Want me to apply this fix?");
		expect(question.sent).toEqual([]);

		resetVinciVerificationState();
		clearVinciAutomationStop();
		const edit = createFixture([character]);
		await edit.type("Fix the failing test.");
		await edit.answer(offer);
		expect(edit.sent.at(-1)?.customType).toBe("vinci-goal-continue");
	});

	const ROWS: Array<[prompt: string, refused: boolean]> = [
		["Why does the test fail?", true],
		["What is wrong with this function?", true],
		["Is this build broken?", true],
		["How would I fix the failing test?", true],
		["Can you tell me what I should fix?", true],
		["Could you explain how to update the README?", true],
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
		// Unclear (verification reports, but scope leaves the edit to the model): strict test only.
		["Can you look into why it fails and check the logs?", false],
		["Why does it fail? Look at the logs.", false],
		// W1: a trailing "?" alone does not make a request a question.
		["Fix the test?", false],
		["But first delete the temp files?", false],
		["Why is this broken? Can't you just fix it?", false],
		["The build is broken?", false],
	];
	it.each(ROWS)("scope, strict test: %j -> edit refused %s", async (prompt, refused) => {
		const f = createFixture([scope]);
		await f.type(prompt);
		const result = await f.call("e1", "edit", { path: "sub/tracked.js", edits: [] });
		expect((result?.reason ?? "").startsWith(ADVISORY), prompt).toBe(refused);
	});

	it("W1: the lenient (verification) test also reads these as edit requests", () => {
		for (const prompt of [
			"Fix the test?",
			"But first delete the temp files?",
			"Why is this broken? Can't you just fix it?",
		]) {
			expect(requestIsQuestionOnly(prompt), prompt).toBe(false);
		}
	});

	it("scope's advisory refusal is exactly the shared constant required-operations matches", async () => {
		const f = createFixture([scope]);
		await f.type("Why does the test fail?");
		expect((await f.call("e1", "edit", { path: "sub/tracked.js", edits: [] }))?.reason).toBe(VINCI_ADVISORY_REFUSAL);
	});

	it("W2: the answered flag only counts while the question is the live request", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture([verification, receipt, scope]);
		await f.type("Why does the test fail?");
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		await f.answer(ANSWER);
		expect(getVinciTaskOutcome()?.state).toBe("DONE");

		// A bare continue keeps the question.
		await f.type("continue");
		recordVinciVerification(CHECK, false, "1 failed: expected 5, got -1", true, "behavioral");
		expect(await f.answer(ANSWER)).toContain("I haven’t changed anything.");
		expect(getVinciTaskOutcome()?.state).toBe("DONE");
		expect(getVinciQuestionAnswered()).toBe("Why does the test fail?");

		// (b) Then an edit request whose edit fails: blocked as on main.
		await f.type("Fix the failing test.");
		expect(getVinciQuestionAnswered()).toBe("");
		await f.call("e2", "edit", { path: "sub/tracked.js", edits: [] }, undefined, "Could not find the exact text.");
		await f.answer("I could not make the change.");
		expect(getVinciTaskOutcome()?.state).toBe("BLOCKED");
		expect(f.exitHint).toBe(3);
	});

	it("W2: a stale flag never decides an edit task, and (c) changed files are never answered", () => {
		const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
		const final = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: ANSWER }] };
		setVinciQuestionAnswered("Why does the test fail?");
		recordVinciVerification(CHECK, false, "1 failed", true, "behavioral");
		const state = getVinciVerificationState();
		expect(classifyVinciLocalTaskState([user("Why does the test fail?"), final], [], state, []).state).toBe("DONE");
		expect(classifyVinciLocalTaskState([user("Fix the failing test."), final], [], state, []).state).toBe("BLOCKED");
		expect(
			classifyVinciLocalTaskState([user("Why does the test fail?"), final], ["sub/tracked.js"], state, []).state,
		).not.toBe("DONE");
	});
});
