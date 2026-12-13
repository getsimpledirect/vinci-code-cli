// Issue #355 (CLI-110): plain no-edit words hold, and no automatic message pushes an edit while they hold.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearVinciAutomationStop } from "../../../../../vinci/extensions/lib/control.ts";
import { currentRequestForbidsEdits, NO_EDIT_STEER_LINE } from "../../../../../vinci/extensions/lib/grader.ts";
import { clearVinciHardStop } from "../../../../../vinci/extensions/lib/hard-stop.ts";
import { resetVinciSourceOwnership } from "../../../../../vinci/extensions/lib/source-ownership-state.ts";
import {
	recordVinciMutation,
	recordVinciVerification,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import character from "../../../../../vinci/extensions/vinci-character.ts";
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
	const branch: Array<{ type: string; message?: Message }> = [];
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
		appendEntry() {},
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

describe("Issue #355: plain no-edit words hold", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		clearVinciHardStop("session-355");
		resetVinciSourceOwnership();
		resetVinciVerificationState();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("recognises a short list of plain no-edit wordings, and scope words cancel them", () => {
		for (const text of [
			NO_EDIT,
			"don't change anything, just tell me why it fails",
			"Do not edit any files.",
			"Don't make any changes.",
			"Just look at the failing test and tell me why.",
			"No changes please. Why does this fail?",
			"Keep it read-only: why is the build red?",
			"I only want an explanation of the failure.",
		])
			expect(forbids(text), text).toBe(true);
		for (const text of [
			SCOPED,
			"Don't make any changes to the README, fix the bug in add.",
			"Do not change any files, just fix the test",
			"Just look at the bug and fix it",
			"do not edit any files in src/; update the docs",
			"Run `do not change any files` as a literal",
			"Don't make any changes to the README.",
			"Do not edit any files in src/.",
			"Fix the failing test in test/add.test.mjs",
		])
			expect(forbids(text), text).toBe(false);
		// Edit consent (B2): a new message is a new request; a bare continue keeps the constraint.
		expect(forbids("Do not change any files.", "yes, fix it")).toBe(false);
		expect(forbids("Do not change any files.", "continue")).toBe(true);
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

		// A change made anyway leaves the check stale: the follow-up only reruns it, with the no-changes line.
		resetVinciVerificationState();
		const stale = createFixture([verification]);
		await stale.type(NO_EDIT);
		recordVinciVerification(CHECK, true, "1 passed", true, "behavioral");
		recordVinciMutation();
		await stale.answer("I edited the file.");
		expect(stale.sent.at(-1)?.content).toBe(
			`Call rerun_check to replay the recorded check and report its result. ${NO_EDIT_STEER_LINE}`,
		);

		resetVinciVerificationState();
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
		await ordinary.type("Explain why the check fails");
		expect(await ordinary.answer(offer)).not.toBe(offer);
		expect(ordinary.sent.at(-1)?.content).not.toContain(NO_EDIT_STEER_LINE);
	});
});
