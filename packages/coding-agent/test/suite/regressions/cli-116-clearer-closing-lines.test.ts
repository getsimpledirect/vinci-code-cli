// CLI-116: clearer closing lines after a refused step and after a piped check.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearVinciAutomationStop,
	resetVinciDeclinedActions,
	setVinciQuestionAnswered,
	vinciDeclinedActions,
} from "../../../../../vinci/extensions/lib/control.ts";
import {
	resetVinciBlockDecisions,
	type VinciBlockDecision,
	vinciRequiredOperations,
} from "../../../../../vinci/extensions/lib/required-operations.ts";
import { VINCI_CREW_HELPER_ENV } from "../../../../../vinci/extensions/lib/scope-drift.ts";
import { getVinciTaskOutcome, setVinciTaskOutcome } from "../../../../../vinci/extensions/lib/task-outcome.ts";
import { resetVinciUiState } from "../../../../../vinci/extensions/lib/ui-state.ts";
import { resetVinciVerificationState } from "../../../../../vinci/extensions/lib/verification-state.ts";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";
import receipt from "../../../../../vinci/extensions/vinci-receipt.ts";
import scope from "../../../../../vinci/extensions/vinci-scope.ts";
import verification, {
	isPipedCheckCommand,
	questionCheckReport,
} from "../../../../../vinci/extensions/vinci-verification.ts";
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
	options: { hasUI?: boolean; mode?: "tui" | "rpc"; confirm?: () => boolean } = {},
) {
	initTheme("dark", false);
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const branch: Array<{ type: string; message?: unknown; customType?: string; data?: unknown }> = [];
	const widgets = new Map<string, WidgetFactory>();
	const run: Message[] = [];
	const cwd = createRepo();
	const ctx = {
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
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
			select: async (_title: string, selectOptions: string[]) => choose(selectOptions),
			confirm: async () => (options.confirm ? options.confirm() : false),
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
		async callBash(id: string, command: string, output = "", isError = false) {
			const input = { command };
			run.push(assistant([{ type: "toolCall", id, name: "bash", arguments: input }]));
			const res = (await emit("tool_call", { toolName: "bash", toolCallId: id, input })) as
				| { block?: boolean; reason?: string }
				| undefined;
			const text = res?.block ? (res.reason ?? "") : output;
			const details = res?.block
				? { vinciBlocked: true }
				: { execution: { exitCode: isError ? 1 : 0, cwd, originalCommand: true } };
			const failed = Boolean(res?.block || isError);
			await emit("tool_result", {
				toolName: "bash",
				toolCallId: id,
				input,
				isError: failed,
				content: [{ type: "text", text }],
				details,
			});
			run.push({
				role: "toolResult",
				toolCallId: id,
				toolName: "bash",
				isError: failed,
				details,
				content: [{ type: "text", text }],
			});
			return res;
		},
		async callWrite(id: string, path: string, content = "export const ok = true;\n") {
			const input = { path, content };
			run.push(assistant([{ type: "toolCall", id, name: "write", arguments: input }]));
			const res = (await emit("tool_call", { toolName: "write", toolCallId: id, input })) as
				| { block?: boolean; reason?: string }
				| undefined;
			const text = res?.block ? (res.reason ?? "") : `Successfully wrote ${path}.`;
			const details = res?.block ? { vinciBlocked: true } : {};
			const failed = Boolean(res?.block);
			await emit("tool_result", {
				toolName: "write",
				toolCallId: id,
				input,
				isError: failed,
				content: [{ type: "text", text }],
				details,
			});
			run.push({
				role: "toolResult",
				toolCallId: id,
				toolName: "write",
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
	/tell them plainly/i,
	/tell the user plainly/i,
	/name the command they could run themselves/i,
	/do not propose it again/i,
	/do not retry/i,
	/\bleave it out\b/i,
	/there is no other way to the same effect/i,
	/\bdo NOT\b/,
];

describe("CLI-116: clearer closing lines after a refused step and after a piped check", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		clearVinciAutomationStop();
		setVinciQuestionAnswered("");
		resetVinciDeclinedActions();
		resetVinciBlockDecisions();
		resetVinciVerificationState();
		resetVinciUiState();
		setVinciTaskOutcome(undefined);
		while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	});

	it("closing box after a scope refusal shows one plain sentence with zero model instructions", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createInteractiveFixture([scope, receipt], (options) =>
			options.includes("Skip it — find another way") ? "Skip it — find another way" : "No, don't",
		);
		await f.type("Check git status and summarize what changed.");
		const refused = await f.callBash("b1", "rm .git/index");
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("name the command they could run themselves");

		await f.answer("I left `.git/index` alone because you skipped deleting files.");
		const receiptText = f.renderReceipt();
		expect(receiptText).toContain("Did not run `rm .git/index` because you said no.");
		for (const pattern of MODEL_INSTRUCTIONS) {
			expect(receiptText, `unexpected model instruction ${pattern}`).not.toMatch(pattern);
		}
		expect(getVinciTaskOutcome()?.reason).toBe("Did not run `rm .git/index` because you said no.");
	});

	it("closing box after a guard refusal shows one plain sentence with zero model instructions", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createInteractiveFixture([guard, receipt], () => "No, don't");
		await f.type("Check git status and summarize what changed.");
		const refused = await f.callBash("b1", "git read-tree HEAD");
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("Tell the user plainly");

		await f.answer("I did not run `git read-tree HEAD` because you declined.");
		const receiptText = f.renderReceipt();
		expect(receiptText).toContain("Did not run `git read-tree HEAD` because you said no.");
		for (const pattern of MODEL_INSTRUCTIONS) {
			expect(receiptText, `unexpected model instruction ${pattern}`).not.toMatch(pattern);
		}
	});

	it("Esc or dismissing a guard or scope prompt says it was dismissed, never 'because you said no'", async () => {
		vi.stubEnv("VINCI_CODE", "1");

		// Guard confirmSafely dismissed (Esc returns undefined)
		const guardSafelyDismiss = createInteractiveFixture([guard, receipt], () => undefined);
		await guardSafelyDismiss.type("Check git status.");
		expect((await guardSafelyDismiss.callBash("b1", "git read-tree HEAD"))?.block).toBe(true);
		await guardSafelyDismiss.answer("The prompt was dismissed.");
		expect(getVinciTaskOutcome()?.reason).toBe("Did not run `git read-tree HEAD` because the prompt was dismissed.");
		expect(guardSafelyDismiss.renderReceipt()).toContain(
			"Did not run `git read-tree HEAD` because the prompt was dismissed.",
		);
		expect(vinciDeclinedActions()).toEqual([]);

		resetVinciBlockDecisions();
		// Guard confirmRisky dismissed
		const guardRiskyDismiss = createInteractiveFixture([guard, receipt], () => undefined);
		await guardRiskyDismiss.type("Check git status.");
		expect((await guardRiskyDismiss.callBash("b2", "git reset --hard HEAD"))?.block).toBe(true);
		await guardRiskyDismiss.answer("The prompt was dismissed.");
		expect(getVinciTaskOutcome()?.reason).toBe(
			"Did not run `git reset --hard HEAD` because the prompt was dismissed.",
		);
		expect(vinciDeclinedActions()).toEqual([]);

		resetVinciBlockDecisions();
		// Scope 3-way pause dismissed
		const scopeDismiss = createInteractiveFixture([scope, receipt], () => undefined);
		await scopeDismiss.type("Check git status.");
		expect((await scopeDismiss.callBash("b3", "rm .git/index"))?.block).toBe(true);
		await scopeDismiss.answer("The prompt was dismissed.");
		expect(getVinciTaskOutcome()?.reason).toBe("Did not run `rm .git/index` because the prompt was dismissed.");
		expect(vinciDeclinedActions()).toEqual([]);
	});

	it("unattended or unanswerable pauses say there was no way to ask, never 'because you said no' or 'paused to check the scope'", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv(VINCI_CREW_HELPER_ENV, "1");

		// Crew helper (rpc + VINCI_CREW_HELPER=1): scopeDecision hits unanswerablePause
		const helperCategory = createInteractiveFixture([scope, receipt], () => "Go ahead", { mode: "rpc", hasUI: true });
		await helperCategory.type("Check git status.");
		expect((await helperCategory.callBash("b1", "rm .git/index"))?.block).toBe(true);
		await helperCategory.answer("Could not ask before deleting.");
		expect(getVinciTaskOutcome()?.reason).toBe("Did not run `rm .git/index` because there was no way to ask.");
		expect(getVinciTaskOutcome()?.reason).not.toContain("you said no");
		expect(vinciDeclinedActions()).toEqual([]);

		resetVinciBlockDecisions();
		// Crew helper hitting volume threshold: unanswerablePause on confirm
		const helperVolume = createInteractiveFixture([scope, receipt], () => "Go ahead", { mode: "rpc", hasUI: true });
		await helperVolume.type("Add helper files.");
		for (let i = 1; i <= 7; i++) {
			expect(await helperVolume.callWrite(`w${i}`, `sub/file-${i}.js`)).toBeUndefined();
		}
		expect((await helperVolume.callWrite("w8", "sub/file-8.js"))?.block).toBe(true);
		await helperVolume.answer("Could not ask at the volume threshold.");
		expect(getVinciTaskOutcome()?.reason).toBe("Did not write `sub/file-8.js` because there was no way to ask.");
		expect(getVinciTaskOutcome()?.reason).not.toContain("paused to check the scope");

		resetVinciBlockDecisions();
		// Headless guard block (hasUI: false)
		const headlessGuard = createInteractiveFixture([guard, receipt], () => "No, don't", { hasUI: false });
		await headlessGuard.type("Check git status.");
		expect((await headlessGuard.callBash("b2", "git read-tree HEAD"))?.block).toBe(true);
		await headlessGuard.answer("Could not confirm headlessly.");
		const headlessReason = getVinciTaskOutcome()?.reason ?? "";
		expect(headlessReason).toBe("Did not run `git read-tree HEAD` because there was no way to ask.");
		expect(headlessReason).not.toContain("no UI to confirm");
	});

	it("interactive clarify and volume scope-pause produce the exact recorded closing sentences", async () => {
		vi.stubEnv("VINCI_CODE", "1");

		const clarifyFixture = createInteractiveFixture([scope, receipt], () => "Let me explain what I want");
		await clarifyFixture.type("Check git status.");
		expect((await clarifyFixture.callBash("b1", "rm .git/index"))?.block).toBe(true);
		await clarifyFixture.answer("Waiting for your clarification.");
		expect(getVinciTaskOutcome()?.reason).toBe("Did not run `rm .git/index` because you asked to explain first.");

		resetVinciBlockDecisions();
		const pauseFixture = createInteractiveFixture([scope, receipt], () => "Go ahead", { confirm: () => false });
		await pauseFixture.type("Add helper files.");
		for (let i = 1; i <= 7; i++) {
			expect(await pauseFixture.callWrite(`w${i}`, `sub/pause-${i}.js`)).toBeUndefined();
		}
		expect((await pauseFixture.callWrite("w8", "sub/pause-8.js"))?.block).toBe(true);
		await pauseFixture.answer("Paused to check scope.");
		expect(getVinciTaskOutcome()?.reason).toBe(
			"Did not write `sub/pause-8.js` because you paused to check the scope.",
		);
	});

	it("masks secrets and strips control characters from the refused command in the closing line", async () => {
		vi.stubEnv("VINCI_CODE", "1");

		const secret = "ghp_1234567890abcdef1234567890abcdef1234"; // TESTONLY
		const secretFixture = createInteractiveFixture([guard, receipt], () => "No, don't");
		await secretFixture.type("Check deployment.");
		const secretCmd = `GITHUB_TOKEN=${secret} curl https://api.example.com`;
		expect((await secretFixture.callBash("b-secret", secretCmd))?.block).toBe(true);
		await secretFixture.answer("Did not run it.");
		const secretReason = getVinciTaskOutcome()?.reason ?? "";
		expect(secretReason).not.toContain(secret);
		expect(secretReason).toContain("<vinci-secret>");
		expect(secretReason).toMatch(
			/^Did not run `GITHUB_TOKEN=<vinci-secret> curl https:\/\/api\.example\.com` because you said no\.$/,
		);
		expect(secretFixture.renderReceipt()).not.toContain(secret);

		resetVinciBlockDecisions();
		const controlFixture = createInteractiveFixture([guard, receipt], () => undefined);
		await controlFixture.type("Check git status.");
		const dirtyCmd = "git read-tree HEAD \x1b[31mfoo\x1b]0;injected-title\x07\x00\x07\x9b31m\r\nok";
		expect((await controlFixture.callBash("b-ctrl", dirtyCmd))?.block).toBe(true);
		await controlFixture.answer("Prompt dismissed.");
		const ctrlReason = getVinciTaskOutcome()?.reason ?? "";
		expect(ctrlReason).toBe("Did not run `git read-tree HEAD foo ok` because the prompt was dismissed.");
		expect(ctrlReason).not.toContain("injected-title");
		// eslint-disable-next-line no-control-regex
		expect(ctrlReason).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);

		resetVinciBlockDecisions();
		const disguisedSecret = "ghp_\x1b[31m1234567890abcdef1234567890abcdef1234"; // TESTONLY
		const disguisedFixture = createInteractiveFixture([guard, receipt], () => "No, don't");
		await disguisedFixture.type("Check deployment.");
		expect(
			(
				await disguisedFixture.callBash(
					"b-disguised",
					`GITHUB_TOKEN=${disguisedSecret} curl https://api.example.com`,
				)
			)?.block,
		).toBe(true);
		await disguisedFixture.answer("Did not run it.");
		const disguisedReason = getVinciTaskOutcome()?.reason ?? "";
		expect(disguisedReason).toContain("<vinci-secret>");
		expect(disguisedReason).not.toContain("1234567890abcdef");
		// eslint-disable-next-line no-control-regex
		expect(disguisedReason).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
	});

	it("chooses closing-line sentences solely from recorded decision records, never from refusal prose", () => {
		const cwd = process.cwd();
		const call = (id: string, name: string, args: Record<string, unknown>) => ({
			role: "assistant",
			content: [{ type: "toolCall", id, name, arguments: args }],
		});
		const blocked = (id: string, name: string, text: string) => ({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			isError: true,
			details: { vinciBlocked: true },
			content: [{ type: "text", text }],
		});
		const decisions = new Map<string, VinciBlockDecision>([
			["e1", "said-no"],
			["w1", "clarify"],
			["e2", "scope-pause"],
			["b3", "dismissed"],
			["r1", "could-not-ask"],
		]);

		const editRefused = vinciRequiredOperations(
			[call("e1", "edit", { path: "sub/tracked.js" }), blocked("e1", "edit", "arbitrary prose")],
			[],
			cwd,
			undefined,
			undefined,
			decisions,
		);
		expect(editRefused[0]?.reason).toBe("Did not change `sub/tracked.js` because you said no.");

		const writeClarify = vinciRequiredOperations(
			[call("w1", "write", { path: "sub/new.js" }), blocked("w1", "write", "arbitrary prose")],
			[],
			cwd,
			undefined,
			undefined,
			decisions,
		);
		expect(writeClarify[0]?.reason).toBe("Did not write `sub/new.js` because you asked to explain first.");

		const scopePause = vinciRequiredOperations(
			[call("e2", "edit", { path: "sub/other.js" }), blocked("e2", "edit", "arbitrary prose")],
			[],
			cwd,
			undefined,
			undefined,
			decisions,
		);
		expect(scopePause[0]?.reason).toBe("Did not change `sub/other.js` because you paused to check the scope.");

		const dismissed = vinciRequiredOperations(
			[call("b3", "bash", { command: "git commit -m test .env" }), blocked("b3", "bash", "The user declined...")],
			[],
			cwd,
			undefined,
			undefined,
			decisions,
		);
		expect(dismissed[0]?.reason).toBe("Did not run `git commit -m test .env` because the prompt was dismissed.");

		const unattended = vinciRequiredOperations(
			[call("r1", "read", { path: "sub/\x1b[31msecret.env" }), blocked("r1", "read", "arbitrary prose")],
			[],
			cwd,
			undefined,
			undefined,
			decisions,
		);
		expect(unattended[0]?.reason).toBe("Did not read `sub/secret.env` because there was no way to ask.");

		// Without a recorded decision, refusal-looking prose must NOT produce "because you said no".
		const withoutDecision = vinciRequiredOperations(
			[
				call("e-no-rec", "edit", { path: "sub/tracked.js" }),
				blocked("e-no-rec", "edit", "The user says changing tracked.js is out of scope — do NOT change it."),
			],
			[],
			cwd,
		);
		expect(withoutDecision[0]?.reason).toMatch(/^Required edit operation for .* failed:/);

		const nonRefusalGuard = vinciRequiredOperations(
			[
				call("b2", "bash", { command: "echo hi > out.txt" }),
				blocked("b2", "bash", "Vinci blocked a shell-based file write; write and edit can create or change files."),
			],
			[],
			cwd,
		);
		expect(nonRefusalGuard[0]?.reason).toMatch(/^Required bash operation for "echo hi > out\.txt" failed:/);
	});

	it("question closing line after a piped check explains that the pipe hid the exit code", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const f = createInteractiveFixture([verification, scope, receipt], () => "No, don't");
		await f.type("Why does the test fail?");
		await f.callBash(
			"b1",
			"node --test test/ 2>&1 | tail -20",
			"✖ add (1.2ms)\n  AssertionError: -1 !== 5\nℹ fail 1",
			false,
		);
		const answer = "The test fails because `add` subtracts (`a - b`) instead of adding.";
		const final = await f.answer(answer);

		expect(final).toBe(
			`${answer}\n\nThe project’s check (node --test test/ 2>&1 | tail -20) didn’t give a result I could confirm — the check was piped, so its exit code was hidden. I haven’t changed anything.`,
		);
		expect(final).not.toContain("so I can’t say whether it passes");
	});

	it("controls: quoted pipe stays non-piped, compound keeps existing stale message, failed check reports failure", () => {
		const piped = questionCheckReport(
			"stale",
			"npm test | head -20",
			"A piped or compound check cannot prove success because later commands can hide its exit code.",
			undefined,
			"/repo",
		);
		expect(piped).toBe(
			"The project’s check (npm test | head -20) didn’t give a result I could confirm — the check was piped, so its exit code was hidden. I haven’t changed anything.",
		);

		const quotedPipe = questionCheckReport("stale", 'npm test -- --grep "a|b"', "", undefined, "/repo");
		expect(quotedPipe).toBe(
			'The project’s check (npm test -- --grep "a|b") didn’t give a result I could confirm, so I can’t say whether it passes. I haven’t changed anything.',
		);

		const compound = questionCheckReport(
			"stale",
			"npm test && echo ok",
			"A piped or compound check cannot prove success because later commands can hide its exit code.",
			undefined,
			"/repo",
		);
		expect(compound).toBe(
			"The project’s check (npm test && echo ok) didn’t give a result I could confirm, so I can’t say whether it passes. I haven’t changed anything.",
		);

		const pipedNoCommand = questionCheckReport(
			"stale",
			"",
			"A piped or compound check cannot prove success because later commands can hide its exit code.",
			undefined,
			"/repo",
		);
		expect(pipedNoCommand).toBe(
			"The project’s check didn’t give a result I could confirm — the check was piped, so its exit code was hidden. I haven’t changed anything.",
		);

		const failed = questionCheckReport("failed", "npm test", "1 failed", undefined, "/repo");
		expect(failed).toBe(
			"The project’s check (npm test) is not passing; I haven’t changed anything. What the check last reported: 1 failed",
		);
	});

	it("isPipedCheckCommand ignores # comments and here-document bodies while still detecting real pipes", () => {
		expect(isPipedCheckCommand("npm test # a | b")).toBe(false);
		expect(isPipedCheckCommand("npm test # don't | break")).toBe(false);
		expect(isPipedCheckCommand("npm test; # a | b")).toBe(false);
		expect(isPipedCheckCommand("python3 - <<'EOF'\na | b\nEOF")).toBe(false);
		expect(isPipedCheckCommand("python3 - <<EOF\nit's a | b\nEOF")).toBe(false);
		expect(isPipedCheckCommand("cat <<-EOF\n\ta | b\n\tEOF")).toBe(false);
		expect(isPipedCheckCommand('cat <<< "a | b"')).toBe(false);
		expect(isPipedCheckCommand("echo ok >| out.txt")).toBe(false);

		expect(isPipedCheckCommand("npm test#tag | head -5")).toBe(true);
		expect(isPipedCheckCommand("cat <<'EOF' | head -5\na | b\nEOF")).toBe(true);
		expect(isPipedCheckCommand("cat <<'EOF'\na | b\nEOF\nnpm test | tail -5")).toBe(true);

		const commentReport = questionCheckReport("stale", "npm test # a | b", "", undefined, "/repo");
		expect(commentReport).toBe(
			"The project’s check (npm test # a | b) didn’t give a result I could confirm, so I can’t say whether it passes. I haven’t changed anything.",
		);

		const heredocReport = questionCheckReport("stale", "python3 - <<'EOF'\na | b\nEOF", "", undefined, "/repo");
		expect(heredocReport).toContain("so I can’t say whether it passes.");
		expect(heredocReport).not.toContain("the check was piped");
	});
});
