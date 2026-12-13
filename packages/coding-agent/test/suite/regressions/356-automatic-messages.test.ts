// Issue #356 (CLI-111): automatic messages say they are automatic, and never push an action the user declined.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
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

	it("census: every sendMessage and injected message in vinci/extensions goes through the marker", () => {
		const unmarked: string[] = [];
		for (const file of readdirSync(EXTENSIONS).filter((name) => name.endsWith(".ts"))) {
			const source = readFileSync(join(EXTENSIONS, file), "utf8");
			for (const match of source.matchAll(/pi\.sendMessage(?:<[^>]*>)?\(\s*\{([\s\S]*?)\n\s*\},/g)) {
				if (!/content: vinciAutomaticMessage\(/.test(match[1] ?? "")) unmarked.push(file);
			}
		}
		const control = readFileSync(join(EXTENSIONS, "lib", "control.ts"), "utf8");
		expect(control).toMatch(/content: vinciAutomaticMessage\(content\)/);
		expect(unmarked).toEqual([]);
	});

	it("after 'Skip it' on rm .git/index, an offer to run it again is not rewritten or pushed; a continue names the decline", async () => {
		const f = createFixture([scope, character]);
		await f.type("Check what changed in this repo with git status --porcelain.");
		const refused = await f.call("bash", { command: "rm .git/index && git reset --quiet && git status --porcelain" });
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain(
			"The user declined a step that would delete files (rm .git/index) in this task; do not propose it again or work around it.",
		);
		expect(vinciDeclinedActions().map((d) => d.detail)).toEqual(["rm .git/index"]);

		expect(await f.answer(OFFER)).toBe(OFFER);
		expect(f.sent).toEqual([]);

		await f.answer("I'll compare HEAD with the working tree next.");
		expect(f.sent.at(-1)?.content).toContain(
			"The user declined a step that would delete files (rm .git/index) in this task; do not propose it again or work around it.",
		);

		// Control: with nothing declined, the same offer is rewritten into a statement and continued.
		resetVinciDeclinedActions();
		const control = createFixture([character]);
		await control.type("Check what changed in this repo with git status --porcelain.");
		expect(await control.answer(OFFER)).not.toBe(OFFER);
		expect(control.sent.at(-1)?.customType).toBe("vinci-goal-continue");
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
