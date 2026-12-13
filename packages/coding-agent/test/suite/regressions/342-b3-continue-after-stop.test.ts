// Issue #342 symptom 3 (CLI-109 B3): a bare continue after a stop keeps the pending check.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
	getVinciAutomationStop,
	requestVinciAutomationStop,
} from "../../../../../vinci/extensions/lib/control.ts";
import { currentRequestForbidsEdits } from "../../../../../vinci/extensions/lib/grader.ts";
import { clearVinciHardStop } from "../../../../../vinci/extensions/lib/hard-stop.ts";
import {
	getVinciVerificationState,
	recordVinciMutation,
	recordVinciVerification,
	recordVinciVerificationRecovery,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import loopbreak, { TURN_CALL_CEILING } from "../../../../../vinci/extensions/vinci-loopbreak.ts";
import verification from "../../../../../vinci/extensions/vinci-verification.ts";

const CHECK = "node --test test/focused.test.mjs";
const tempDirs: string[] = [];

function createRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vinci-342-b3-")));
	tempDirs.push(dir);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	mkdirSync(join(dir, "pkg", "src"), { recursive: true });
	writeFileSync(join(dir, "pkg", "src", "app.mjs"), "export const add = (a, b) => a - b;\n", "utf8");
	git("add", "pkg/src/app.mjs");
	git("commit", "-m", "initial");
	return dir;
}

type Entry = { type: string; customType?: string; data?: unknown };

function createFixture(cwd: string, branch: Entry[] = [], extensions = [loopbreak, verification]) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const controls: string[] = [];
	const session = { pending: false }; // what AgentSession's hasPendingMessages() would report
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd,
		sessionManager: { getSessionId: () => "session-342-b3", getBranch: () => branch },
		ui: { notify() {}, setWidget() {}, setWorkingMessage() {}, setWorkingIndicator() {} },
		hasPendingMessages: () => session.pending,
		abort() {},
	};
	const api = {
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			if (!handlers[name]) handlers[name] = [];
			handlers[name].push(fn);
		},
		sendMessage(message: { customType: string }) {
			controls.push(message.customType);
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
		controls,
		session,
		emit,
		/** A prompt typed while idle: input, then a new agent run. */
		async type(text: string) {
			await emit("input", { text, source: "interactive" });
			await emit("agent_start", {});
		},
		/** A prompt typed while a run streams: queued now, delivered later at message_start. */
		queue(text: string) {
			return emit("input", { text, source: "interactive", streamingBehavior: "followUp" });
		},
		deliver(text: string) {
			return emit("message_start", { message: { role: "user", content: [{ type: "text", text }] } });
		},
		async call(toolName: string, input: unknown) {
			return (await emit("tool_call", { toolName, input })) as { block?: boolean; reason?: string } | undefined;
		},
	};
}

const pendingCheck = () => {
	const state = getVinciVerificationState();
	return state.variant === "normal" ? { status: state.status, required: state.requiredCommand } : undefined;
};
const recoveryAttempts = () => {
	const state = getVinciVerificationState();
	return state.variant === "normal" ? state.recoveryAttempts : -1;
};

/** Turn 1 changed the project and its required check failed; then Vinci stopped. */
function failedCheckThenStop() {
	recordVinciMutation();
	recordVinciVerification(CHECK, false, "1 failed", true, "behavioral");
	requestVinciAutomationStop("Vinci reached the limit of 25 actions allowed in one turn before finishing.");
}

describe("Issue #342 B3: continue after a stop keeps the pending check", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		clearVinciHardStop("session-342-b3");
		resetVinciVerificationState();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("(2b & 3) a typed continue keeps the failed check and starts in post-change pacing", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(createRepo());
		await f.type("Fix add in pkg/src/app.mjs");
		failedCheckThenStop();
		await f.type("continue");
		expect(getVinciAutomationStop().stopped).toBe(false);
		expect(pendingCheck()).toEqual({ status: "failed", required: CHECK });
		// Eight reads before any new edit: pre-change ownership pacing would steer on the 8th.
		for (let line = 1; line <= 8; line++) {
			expect(await f.call("read", { path: "pkg/src/app.mjs", offset: line, limit: 1 })).toBeUndefined();
		}
		expect(await f.call("bash", { command: "cat pkg/src/app.mjs" })).toBeUndefined();
		expect(f.controls).not.toContain("vinci-source-ownership");
		// (3b) git status is not the pending check: it stays failed.
		expect(await f.call("bash", { command: "git status --porcelain" })).toBeUndefined();
		await f.emit("tool_result", {
			toolName: "bash",
			input: { command: "git status --porcelain" },
			content: [{ type: "text", text: " M pkg/src/app.mjs" }],
			details: {},
			isError: false,
		});
		expect(pendingCheck()).toEqual({ status: "failed", required: CHECK });
	});

	it("(2b & 3) an affirmed continue also resumes the same task and keeps the check", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(createRepo());
		await f.type("Fix add in pkg/src/app.mjs");
		failedCheckThenStop();
		await f.type("ok, continue");
		expect(pendingCheck()).toEqual({ status: "failed", required: CHECK });
		for (let line = 1; line <= 8; line++) await f.call("read", { path: "pkg/src/app.mjs", offset: line, limit: 1 });
		expect(f.controls).not.toContain("vinci-source-ownership");
	});

	it("(2b & 3 control) a new request resets the check and starts in pre-change pacing", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(createRepo());
		await f.type("Fix add in pkg/src/app.mjs");
		failedCheckThenStop();
		await f.type("now fix the parser");
		expect(pendingCheck()?.status).not.toBe("failed");
		for (let line = 1; line <= 8; line++) await f.call("read", { path: "pkg/src/app.mjs", offset: line, limit: 1 });
		expect(f.controls).toContain("vinci-source-ownership");
	});

	it("the action cap holds every resume form; edit consent still treats affirmed forms as new requests", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_TURNSTOP", "1");
		const f = createFixture(createRepo());
		await f.type("Write many files");
		for (let i = 1; i <= TURN_CALL_CEILING; i++) await f.call("write", { path: `f-${i}.txt`, content: "x" });
		const capped = (await f.call("write", { path: "over.txt", content: "x" })) as {
			vinciActionLimitStop?: { continuePattern: RegExp };
		};
		const pattern = capped?.vinciActionLimitStop?.continuePattern;
		expect(pattern).toBeDefined();
		for (const text of ["continue", "Resume!", "sure, continue", "ok continue", "carry on", "finish it"])
			expect(pattern!.test(text), text).toBe(true);
		expect(pattern!.test("proceed")).toBe(false);

		// EDIT CONSENT is the narrower meaning: after a no-edit request, only a bare continue keeps it.
		const readOnly =
			"This is a read-only verification request: you must not edit, write, stage, commit, restore, or remove any project file.";
		const forbids = (reply: string) =>
			currentRequestForbidsEdits({
				sessionManager: {
					getBranch: () =>
						[readOnly, reply].map((text) => ({
							type: "message",
							message: { role: "user", content: [{ type: "text", text }] },
						})),
				},
			} as never);
		expect(forbids("continue")).toBe(true);
		expect(forbids("sure, continue")).toBe(false);
		expect(forbids("ok continue")).toBe(false);
		expect(forbids("carry on")).toBe(false);
	});

	it("(3) a continue typed while streaming keeps the stop until delivery and then keeps the check", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(createRepo());
		await f.type("Fix add in pkg/src/app.mjs");
		failedCheckThenStop();
		await f.queue("continue");
		expect(getVinciAutomationStop().stopped).toBe(true);
		await f.deliver("continue");
		expect(getVinciAutomationStop().stopped).toBe(false);
		expect(pendingCheck()).toEqual({ status: "failed", required: CHECK });

		// A queued new request still resets verification when it is delivered.
		failedCheckThenStop();
		await f.queue("Now add a multiply function");
		await f.deliver("Now add a multiply function");
		expect(getVinciAutomationStop().stopped).toBe(false);
		expect(pendingCheck()?.status).not.toBe("failed");
	});

	it("(3) a queued prompt matches its delivery on trimmed text", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(createRepo());
		await f.type("Fix add in pkg/src/app.mjs");
		failedCheckThenStop();
		await f.queue("  continue \n");
		expect(getVinciAutomationStop().stopped).toBe(true);
		await f.deliver("continue");
		expect(getVinciAutomationStop().stopped).toBe(false);
		expect(pendingCheck()).toEqual({ status: "failed", required: CHECK });
	});

	for (const [name, agentEnd, pending] of [
		["(3) agent_end with messages still pending keeps the queued continue", { messages: [] }, true],
		["(3) agent_end that will retry keeps the queued continue", { messages: [], willRetry: true }, false],
	] as const) {
		it(name, async () => {
			vi.stubEnv("VINCI_CODE", "1");
			const f = createFixture(createRepo());
			await f.type("Fix add in pkg/src/app.mjs");
			failedCheckThenStop();
			await f.queue("continue");
			f.session.pending = pending;
			await f.emit("agent_end", agentEnd);
			expect(getVinciAutomationStop().stopped).toBe(true);
			await f.deliver("continue");
			expect(getVinciAutomationStop().stopped).toBe(false);
			expect(pendingCheck()).toEqual({ status: "failed", required: CHECK });
		});
	}

	it("(3) a queued prompt not delivered by agent_end is dropped and cannot match a later message", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(createRepo());
		await f.type("Fix add in pkg/src/app.mjs");
		failedCheckThenStop();
		await f.queue("Start over on something else");
		await f.emit("agent_end", { messages: [] });
		await f.deliver("Start over on something else");
		expect(getVinciAutomationStop().stopped).toBe(true);
		expect(pendingCheck()).toEqual({ status: "failed", required: CHECK });
	});

	it("(3c) continue after a stop resets recovery attempts, typed or queued; the check stays failed", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createFixture(createRepo(), [], [verification]);
		failedCheckThenStop();
		recordVinciVerificationRecovery();
		recordVinciVerificationRecovery();
		await f.emit("input", { text: "continue", source: "interactive" });
		expect(recoveryAttempts()).toBe(0);
		expect(pendingCheck()?.status).toBe("failed");

		// One attempt (not exhausted), stopped, continue queued mid-stream: reset happens at delivery.
		recordVinciVerificationRecovery();
		requestVinciAutomationStop("Vinci stopped this turn.");
		await f.queue("continue");
		expect(recoveryAttempts()).toBe(1);
		await f.deliver("continue");
		expect(getVinciAutomationStop().stopped).toBe(false);
		expect(recoveryAttempts()).toBe(0);
		expect(pendingCheck()?.status).toBe("failed");

		// Not stopped and not exhausted: a continue leaves the attempts alone.
		recordVinciVerificationRecovery();
		await f.emit("input", { text: "continue", source: "interactive" });
		expect(recoveryAttempts()).toBe(1);
	});

	it("(3e) after a cold restart, continue resets persisted exhausted recovery attempts", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const repo = createRepo();
		const branch: Entry[] = [];
		createFixture(repo, branch, [verification]);
		recordVinciMutation();
		recordVinciVerification(CHECK, false, "1 failed", true, "behavioral");
		recordVinciVerificationRecovery();
		recordVinciVerificationRecovery();
		branch.push({ type: "custom", customType: "vinci-verification-state", data: { ...getVinciVerificationState() } });

		resetVinciVerificationState();
		const restarted = createFixture(repo, branch, [verification]);
		await restarted.emit("session_start", {});
		expect(getVinciAutomationStop().stopped).toBe(false);
		expect(recoveryAttempts()).toBe(2);
		await restarted.emit("input", { text: "continue", source: "interactive" });
		expect(recoveryAttempts()).toBe(0);
		expect(pendingCheck()).toEqual({ status: "failed", required: CHECK });
	});
});
