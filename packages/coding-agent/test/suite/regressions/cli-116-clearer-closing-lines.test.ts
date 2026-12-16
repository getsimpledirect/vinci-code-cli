// CLI-116: the closing line after a held step shows no text written for the model, and no secrets.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
	resetVinciDeclinedActions,
	setVinciQuestionAnswered,
} from "../../../../../vinci/extensions/lib/control.ts";
import { vinciRequiredOperations } from "../../../../../vinci/extensions/lib/required-operations.ts";
import { getVinciTaskOutcome, setVinciTaskOutcome } from "../../../../../vinci/extensions/lib/task-outcome.ts";
import { resetVinciUiState } from "../../../../../vinci/extensions/lib/ui-state.ts";
import { resetVinciVerificationState } from "../../../../../vinci/extensions/lib/verification-state.ts";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";
import receipt from "../../../../../vinci/extensions/vinci-receipt.ts";
import scope from "../../../../../vinci/extensions/vinci-scope.ts";
import { questionCheckReport } from "../../../../../vinci/extensions/vinci-verification.ts";
import { initTheme, type Theme, theme } from "../../../src/modes/interactive/theme/theme.ts";

const tempDirs: string[] = [];
let sequence = 0;

function stripAnsi(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function createRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vinci-cli-116-")));
	tempDirs.push(dir);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	mkdirSync(join(dir, "sub"), { recursive: true });
	writeFileSync(join(dir, "sub", "tracked.js"), "export const add = (a, b) => a - b;\n", "utf8");
	writeFileSync(join(dir, "package.json"), '{"scripts":{"test":"node --test"}}\n', "utf8");
	git("add", ".");
	git("commit", "-qm", "initial");
	return dir;
}

type Part = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };
type Message = { role: string; content: Part[]; stopReason?: string; [key: string]: unknown };
type WidgetFactory = (tui: unknown, t: Theme) => { render(width: number): string[] };

const assistant = (content: Part[]): Message => ({
	role: "assistant",
	provider: "vinci",
	model: "vinci-fort",
	stopReason: "stop",
	timestamp: ++sequence,
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.001 } },
	content,
});

function createInteractiveFixture(
	extensions: Array<(api: never) => void>,
	choose: (options: string[]) => string | undefined,
	mode = "tui",
) {
	initTheme("dark", false);
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const branch: Array<{ type: string; message?: unknown; customType?: string; data?: unknown }> = [];
	const widgets = new Map<string, WidgetFactory>();
	const run: Message[] = [];
	const cwd = createRepo();
	const ctx = {
		hasUI: true,
		mode,
		cwd,
		getContextUsage: () => ({ percent: 0, tokens: 0 }),
		sessionManager: { getSessionId: () => "session-cli-116", getBranch: () => branch },
		ui: {
			theme,
			notify() {},
			setWidget(name: string, factory: WidgetFactory | undefined) {
				if (factory) widgets.set(name, factory);
				else widgets.delete(name);
			},
			setStatus() {},
			setTitle() {},
			setFooter() {},
			setWorkingVisible() {},
			setWorkingMessage() {},
			setWorkingIndicator() {},
			select: async (_title: string, options: string[]) => choose(options),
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
		sendMessage() {},
		registerCommand() {},
		registerTool() {},
		registerShortcut() {},
		registerFlag() {},
		getFlag() {},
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
			if (name === "tool_call" && (res as { block?: boolean } | undefined)?.block) return res;
		}
		return last;
	};
	return {
		cwd,
		async type(text: string) {
			const user = { role: "user", content: [{ type: "text", text }], timestamp: ++sequence };
			branch.push({ type: "message", message: user });
			run.push(user as Message);
			await emit("input", { text, source: "interactive" });
			await emit("before_agent_start", { prompt: text, systemPrompt: "base" });
			await emit("agent_start", {});
		},
		callBash(id: string, command: string, output = "", isError = false) {
			return this.callTool(id, "bash", { command }, output, isError);
		},
		async callTool(id: string, toolName: string, input: Record<string, unknown>, output = "", isError = false) {
			run.push(assistant([{ type: "toolCall", id, name: toolName, arguments: input }]));
			const res = (await emit("tool_call", { toolName, toolCallId: id, input })) as
				| { block?: boolean; reason?: string }
				| undefined;
			const text = res?.block ? (res.reason ?? "") : output;
			const details = res?.block
				? { vinciBlocked: true }
				: { execution: { exitCode: isError ? 1 : 0, cwd, originalCommand: true } };
			const failed = Boolean(res?.block || isError);
			await emit("tool_result", {
				toolName,
				toolCallId: id,
				input,
				isError: failed,
				content: [{ type: "text", text }],
				details,
			});
			run.push({
				role: "toolResult",
				toolCallId: id,
				toolName,
				isError: failed,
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
		renderReceipt(): string {
			const factory = widgets.get("vinci-receipt");
			if (!factory) return "";
			return stripAnsi(factory({}, theme).render(140).join("\n"));
		},
	};
}

const MODEL_INSTRUCTIONS = [
	/the user/i,
	/plainly/i,
	/name the command they could run themselves/i,
	/do not (?:propose|retry)/i,
	/another way/i,
	/\bdo NOT\b/,
];
const TOKEN = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");

const call = (id: string, command: string) => ({
	role: "assistant",
	content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
});
const result = (id: string, text: string, vinciBlocked: boolean) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "bash",
	isError: true,
	details: { vinciBlocked },
	content: [{ type: "text", text }],
});
const reasons = (messages: unknown[]) => vinciRequiredOperations(messages as never).map((op) => op.reason);

describe("CLI-116: the closing line after a held step", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		setVinciQuestionAnswered("");
		resetVinciDeclinedActions();
		resetVinciVerificationState();
		resetVinciUiState();
		setVinciTaskOutcome(undefined);
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	// The same line for every answer: it must never say who refused or why.
	it.each([
		["scope", scope, "rm .git/index", "Skip it — find another way"],
		["scope", scope, "rm .git/index", "Let me explain what I want"],
		["scope", scope, "rm .git/index", undefined],
		["guard", guard, "git read-tree HEAD", "No, don't"],
		["guard", guard, "git read-tree HEAD", undefined],
	])("%s: one plain sentence, whatever the answer (%#)", async (_name, extension, command, choice) => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createInteractiveFixture([extension, receipt], () => choice);
		await f.type("Check git status and summarize what changed.");
		const refused = await f.callBash("b1", command);
		expect(refused?.block).toBe(true);
		// Control: the model still gets its instructions, so there was something to keep off the screen.
		expect(MODEL_INSTRUCTIONS.some((pattern) => pattern.test(refused?.reason ?? ""))).toBe(true);

		await f.answer("I left it alone.");
		const line = `The command "${command}" was not completed.`;
		expect(getVinciTaskOutcome()?.reason).toBe(line);
		const shown = f.renderReceipt();
		expect(shown).toContain(line);
		for (const pattern of MODEL_INSTRUCTIONS) expect(shown).not.toMatch(pattern);
	});

	it("a held file change names the file", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createInteractiveFixture([guard, receipt], () => undefined);
		await f.type("Update the example settings.");
		expect((await f.callTool("w1", "write", { path: ".env", content: "A=1" }))?.block).toBe(true);
		await f.answer("I left it alone.");
		expect(getVinciTaskOutcome()?.reason).toBe(`The change to "${join(f.cwd, ".env")}" was not completed.`);
	});

	it("a later real failure of the same command is reported as that failure", () => {
		const held = [call("b1", "rm x"), result("b1", "Blocked — the user declined.", true)];
		expect(reasons(held)).toEqual(['The command "rm x" was not completed.']);
		expect(reasons([...held, call("b2", "rm x"), result("b2", "sandbox offline", false)])).toEqual([
			'Required bash operation for "rm x" failed: sandbox offline',
		]);
	});

	it("a tool failure that is not a hold keeps its diagnostic", () => {
		expect(reasons([call("b1", "rm x"), result("b1", "outside the project folder", false)])).toEqual([
			'Required bash operation for "rm x" failed: outside the project folder',
		]);
	});

	it.each([true, false])("masks secrets and removes control characters (held: %s)", (vinciBlocked) => {
		// The token crosses the 200-character cut, so cutting before masking would leave part of it.
		const command = `curl \u001b[31mred\u0007\u202e ${"a".repeat(158)} https://x.test/${TOKEN}`;
		const [reason] = reasons([
			call("b1", command),
			result("b1", `Failed ${TOKEN} \u001b]0;title\u0007 x`, vinciBlocked),
		]);
		expect(reason).toContain("curl red aaa");
		expect(reason).not.toContain(TOKEN.slice(0, 8));
		expect(reason).not.toMatch(/[\p{Cc}\p{Cf}]|\[31m/u);
	});

	it("removes control and invisible characters when there is no secret, and keeps the words", () => {
		const [reason] = reasons([call("b1", "rm \u001b[31mred\u0007\u202e.txt"), result("b1", "no", true)]);
		expect(reason).toBe('The command "rm red.txt" was not completed.');
	});

	it("masks the command and folder in the line about the project's check, and keeps its wording", () => {
		// The token crosses the 68-character cut.
		const command = `npm test --reporter=spec --runInBand --x=1 abcde ${TOKEN} \u001b[31mred`;
		const line = questionCheckReport("stale", command, "", `/tmp/${TOKEN}`, "/repo");
		expect(line).not.toContain(TOKEN.slice(0, 8));
		expect(line).not.toMatch(/[\p{Cc}\p{Cf}]|\[31m/u);
		expect(questionCheckReport("stale", "npm test | head", "", undefined, "/repo")).toBe(
			"The project’s check (npm test | head) didn’t give a result I could confirm, so I can’t say whether it passes. I haven’t changed anything.",
		);
	});
});
