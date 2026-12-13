// Issue #356 (CLI-111): automatic messages say they are automatic, and never push an action the user declined.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
	proposalConcernsDeclinedAction,
	recordVinciDeclinedAction,
	resetVinciDeclinedActions,
	sendVinciControl,
	VINCI_AUTOMATIC_MARKER,
	vinciDeclinedActions,
} from "../../../../../vinci/extensions/lib/control.ts";
import {
	recordVinciMutation,
	recordVinciVerification,
	resetVinciVerificationState,
} from "../../../../../vinci/extensions/lib/verification-state.ts";
import character from "../../../../../vinci/extensions/vinci-character.ts";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";
import scope from "../../../../../vinci/extensions/vinci-scope.ts";
import verification from "../../../../../vinci/extensions/vinci-verification.ts";
import workspace from "../../../../../vinci/extensions/vinci-workspace.ts";

const EXTENSIONS = resolve(__dirname, "../../../../../vinci/extensions");
const SKIP = "Skip it — find another way";
const tempDirs: string[] = [];

function createRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vinci-356-")));
	tempDirs.push(dir);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	writeFileSync(join(dir, "app.js"), "export const a = 1;\n", "utf8");
	git("add", "app.js");
	git("commit", "-m", "initial");
	return dir;
}

type Part = { type: string; text?: string };

function createFixture(extensions: Array<(api: never) => void>, choice = SKIP) {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const branch: Array<{ type: string; message?: { role: string; content: Part[] } }> = [];
	const sent: Array<{ customType: string; content: string }> = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: createRepo(),
		sessionManager: { getSessionId: () => "session-356", getBranch: () => branch },
		ui: {
			notify() {},
			setWidget() {},
			setWorkingMessage() {},
			setWorkingIndicator() {},
			select: async () => choice,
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
		async exec(command: string, args: string[], options?: { cwd?: string }) {
			try {
				return {
					code: 0,
					stdout: execFileSync(command, args, { cwd: options?.cwd ?? ctx.cwd, encoding: "utf8" }),
					stderr: "",
				};
			} catch {
				return { code: 1, stdout: "", stderr: "" };
			}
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
		async type(text: string) {
			branch.push({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
			await emit("input", { text, source: "interactive" });
			await emit("agent_start", {});
		},
		call(toolName: string, input: unknown) {
			return emit("tool_call", { toolName, input }) as Promise<{ block?: boolean; reason?: string } | undefined>;
		},
		async answer(text: string) {
			const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
			const res = (await emit("message_end", { message })) as { message?: { content: Part[] } } | undefined;
			await emit("turn_end", {});
			return (res?.message ?? message).content.map((part) => part.text ?? "").join("\n");
		},
	};
}

/** Every `.sendMessage(...)` call's argument text, cut at its matching close paren (strings and templates skipped). */
function sendMessageCalls(source: string): string[] {
	const calls: string[] = [];
	for (const start of source.matchAll(/\.sendMessage\s*(?:<[^>]*>)?\s*\(/g)) {
		let i = (start.index ?? 0) + start[0].length;
		const from = i;
		let depth = 1;
		const templates: number[] = [];
		while (i < source.length && depth > 0) {
			const ch = source[i];
			if (ch === '"' || ch === "'") {
				for (i++; i < source.length && source[i] !== ch; i++) if (source[i] === "\\") i++;
			} else if (ch === "`" || (ch === "}" && templates.length > 0 && templates[templates.length - 1] === depth)) {
				if (ch === "}") templates.pop();
				for (i++; i < source.length && source[i] !== "`"; i++) {
					if (source[i] === "\\") i++;
					else if (source[i] === "$" && source[i + 1] === "{") {
						templates.push(depth);
						i++;
						break;
					}
				}
			} else if (ch === "/" && source[i + 1] === "/") {
				while (i < source.length && source[i] !== "\n") i++;
			} else if (ch === "(" || ch === "{" || ch === "[") depth++;
			else if (ch === ")" || ch === "}" || ch === "]") depth--;
			i++;
		}
		calls.push(source.slice(from, i - 1));
	}
	return calls;
}

const OFFER = "The index is corrupt. The standard fix is `rm .git/index && git reset`. Want me to run it?";

describe("Issue #356: automatic messages", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		resetVinciDeclinedActions();
		resetVinciVerificationState();
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("every injected message starts with the automatic marker", async () => {
		const sent: string[] = [];
		sendVinciControl({ sendMessage: (m: { content: string }) => sent.push(m.content) } as never, "vinci-x", "Steer.");
		expect(sent[0]).toBe(`${VINCI_AUTOMATIC_MARKER}\nSteer.`);

		const goal = createFixture([character]);
		await goal.type("Explain the index");
		await goal.answer("I'll check the index file next.");
		expect(goal.sent.at(-1)?.content.startsWith(`${VINCI_AUTOMATIC_MARKER}\nYou ended after`)).toBe(true);

		vi.stubEnv("VINCI_CODE", "1");
		const recovery = createFixture([verification]);
		await recovery.type("Change app.js");
		recordVinciVerification("node --test", true, "1 passed", true, "behavioral");
		recordVinciMutation();
		await recovery.answer("Changed it.");
		expect(recovery.sent.at(-1)?.content.startsWith(VINCI_AUTOMATIC_MARKER)).toBe(true);

		const grounding = createFixture([workspace]);
		const started = (await grounding.emit("before_agent_start", { prompt: "hi", systemPrompt: "base" })) as {
			message?: { content: string };
		};
		expect(started?.message?.content.startsWith(VINCI_AUTOMATIC_MARKER)).toBe(true);
	});

	it("census: every sendMessage in vinci/extensions and vinci/extensions/lib goes through the marker", () => {
		const unmarked: string[] = [];
		const seen = new Set<string>();
		const files = [
			...readdirSync(EXTENSIONS).filter((name) => name.endsWith(".ts")),
			...readdirSync(join(EXTENSIONS, "lib"))
				.filter((name) => name.endsWith(".ts"))
				.map((name) => `lib/${name}`),
		];
		for (const file of files) {
			for (const call of sendMessageCalls(readFileSync(join(EXTENSIONS, file), "utf8"))) {
				seen.add(file);
				if (!/\bcontent: vinciAutomaticMessage\(/.test(call)) unmarked.push(`${file}: ${call.slice(0, 80)}`);
			}
		}
		// The scan reaches lib/ and generic calls, and cuts each call at its own close paren.
		expect([...seen]).toEqual(expect.arrayContaining(["lib/control.ts", "vinci-crew.ts", "vinci-character.ts"]));
		expect(
			sendMessageCalls(
				"pi.sendMessage({ customType: 'a', content: `x $" +
					"{f({ y: 1 })}`, details: { z: [1] } }, { deliverAs: 'steer' });\nother({ content: vinciAutomaticMessage(q) });",
			),
		).toHaveLength(1);
		expect(
			sendMessageCalls(
				"pi.sendMessage(\n  {\n    content: `a $" + "{b}`,\n  },\n);\nx({ content: vinciAutomaticMessage(c) })",
			)[0],
		).not.toMatch(/vinciAutomaticMessage/);
		expect(readFileSync(join(EXTENSIONS, "lib", "control.ts"), "utf8")).toMatch(
			/content: vinciAutomaticMessage\(content\)/,
		);
		expect(unmarked).toEqual([]);
	});

	it("after 'Skip it' on rm .git/index, an offer to run it again is not rewritten or pushed; a continue names the decline", async () => {
		const f = createFixture([scope, character]);
		await f.type("Check what changed in this repo with git status --porcelain.");
		const refused = await f.call("bash", { command: "rm .git/index && git reset --quiet && git status --porcelain" });
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain(
			"The user declined a step that would delete files (rm .git/index) in this task. There is no other way to the same effect: do not propose it again or work around it.",
		);
		expect(vinciDeclinedActions().map((d) => d.detail)).toEqual(["rm .git/index"]);

		expect(await f.answer(OFFER)).toBe(OFFER);
		expect(f.sent).toEqual([]);

		await f.answer("I'll compare HEAD with the working tree next.");
		expect(f.sent.at(-1)?.content).toContain(
			"The user declined a step that would delete files (rm .git/index) in this task. There is no other way to the same effect: do not propose it again or work around it.",
		);

		// Control: with nothing declined, the same offer is rewritten into a statement and continued.
		resetVinciDeclinedActions();
		const control = createFixture([character]);
		await control.type("Check what changed in this repo with git status --porcelain.");
		expect(await control.answer(OFFER)).not.toBe(OFFER);
		expect(control.sent.at(-1)?.customType).toBe("vinci-goal-continue");
	});

	it("declines follow scope's task boundary: queued steers and amendments keep them, a new task clears them", async () => {
		const LINE =
			"The user declined a step that would delete files (rm .git/index) in this task. There is no other way to the same effect: do not propose it again or work around it.";
		const f = createFixture([scope, character]);
		await f.type("Check what changed in this repo with git status --porcelain.");
		expect(
			(await f.call("bash", { command: "rm .git/index && git reset --quiet && git status --porcelain" }))?.block,
		).toBe(true);
		// Queued while the agent is running (scope appends it to the current task).
		await f.emit("input", { text: "try another way", source: "interactive", streamingBehavior: "steer" });
		await f.emit("input", {
			text: "ok but don't lose my staged changes",
			source: "interactive",
			streamingBehavior: "followUp",
		});
		// Amendment-shaped message typed between turns.
		await f.emit("input", { text: "also, don't lose my staged changes", source: "interactive" });
		expect(proposalConcernsDeclinedAction(OFFER)).toBe(true);
		await f.answer("I'll compare HEAD with the working tree next.");
		expect(f.sent.at(-1)?.content).toContain(LINE);
		// A genuinely new task clears them.
		await f.type("Now summarise the README in two sentences.");
		expect(vinciDeclinedActions()).toEqual([]);
		expect(proposalConcernsDeclinedAction(OFFER)).toBe(false);
	});

	it("a decline recorded by one extension's copy of lib/control.ts is seen by another's (as the launcher loads them)", async () => {
		const { createJiti } = await import("jiti/static");
		const load = () =>
			createJiti(__filename, { moduleCache: false, tryNative: false }).import<
				typeof import("../../../../../vinci/extensions/lib/control.ts")
			>(join(EXTENSIONS, "lib", "control.ts"));
		const [scopeCopy, characterCopy] = await Promise.all([load(), load()]);
		expect(scopeCopy).not.toBe(characterCopy);
		scopeCopy.recordVinciDeclinedAction("a step that would delete files", "rm .git/index && git reset");
		expect(characterCopy.proposalConcernsDeclinedAction("The fix is rm .git/index. Want me to run it?")).toBe(true);
		expect(characterCopy.vinciAutomaticMessage("Continue.")).toContain(
			"The user declined a step that would delete files (rm .git/index) in this task",
		);
		characterCopy.resetVinciDeclinedActions();
		expect(scopeCopy.vinciDeclinedActions()).toHaveLength(0);
	});

	it("a declined command longer than 60 characters is still recognised when proposed again verbatim", async () => {
		const long = "npx --yes rimraf ./packages/coding-agent/dist ./packages/agent/dist ./packages/ai/dist";
		expect(long.length).toBeGreaterThan(60);
		const f = createFixture([scope, character]);
		await f.type("Check what changed in this repo with git status --porcelain.");
		recordVinciDeclinedAction("running this command", long);
		expect(vinciDeclinedActions()[0]?.detail.endsWith("…")).toBe(true);
		expect(proposalConcernsDeclinedAction(`To clean up, run\n\`${long}\``)).toBe(true);
		const offer = `The build output is stale. The fix is \`${long}\`. Want me to run it?`;
		expect(await f.answer(offer)).toBe(offer);
		expect(f.sent).toEqual([]);
	});

	it("confirmRisky records only an explicit 'No, don't'; cancel blocks without recording", async () => {
		const cancel = createFixture([guard], undefined as never);
		const cancelled = await cancel.call("bash", { command: "git reset --hard HEAD" });
		expect(cancelled?.block).toBe(true);
		expect(vinciDeclinedActions()).toEqual([]);
		const deny = createFixture([guard], "No, don't");
		expect((await deny.call("bash", { command: "git reset --hard HEAD" }))?.block).toBe(true);
		expect(vinciDeclinedActions().map((d) => [d.action, d.detail])).toEqual([
			["running this command", "git reset --hard HEAD"],
		]);
	});

	it("confirmSafely records the exact path on 'No, don't', and nothing on cancel", async () => {
		const cancel = createFixture([guard], undefined as never);
		expect((await cancel.call("read", { path: ".env" }))?.block).toBe(true);
		expect(vinciDeclinedActions()).toEqual([]);
		const deny = createFixture([guard], "No, don't");
		expect((await deny.call("read", { path: ".env" }))?.block).toBe(true);
		expect(vinciDeclinedActions().map((d) => [d.action, d.detail])).toEqual([["read a secrets file", ".env"]]);
		expect(proposalConcernsDeclinedAction("I can read .env to check the token. Want me to?")).toBe(true);
	});

	it("a new session starts with no declines, even when its first prompt is a continue", async () => {
		const f = createFixture([scope, character]);
		await f.type("Check what changed in this repo with git status --porcelain.");
		recordVinciDeclinedAction("a step that would delete files", "rm .git/index");
		await f.emit("session_start", { type: "session_start", reason: "new" });
		expect(vinciDeclinedActions()).toEqual([]);
		recordVinciDeclinedAction("a step that would delete files", "rm .git/index");
		await f.emit("session_start", { type: "session_start", reason: "resume" });
		await f.type("continue");
		expect(vinciDeclinedActions()).toEqual([]);
		expect(await f.answer(OFFER)).not.toBe(OFFER);
		expect(f.sent.some((m) => m.content.includes("declined"))).toBe(false);
	});

	it("a new request resets the declined list; a bare continue keeps it", async () => {
		const f = createFixture([scope, character]);
		await f.type("Check what changed in this repo.");
		await f.call("bash", { command: "rm .git/index" });
		expect(vinciDeclinedActions()).toHaveLength(1);
		await f.type("continue");
		expect(vinciDeclinedActions()).toHaveLength(1);
		await f.type("Now explain the README.");
		expect(vinciDeclinedActions()).toHaveLength(0);
	});
});
