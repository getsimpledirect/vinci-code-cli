// Issue #357 (CLI-109 acceptance UX defects):
// 1. Repeat steer count matches actual prior runs (never says "3 times" on 2nd call).
// 2. Refused edit/write rows show their guard category in the collapsed summary.
// 3. Action-cap stop offers one remedy ("Type continue") instead of two ("try again" + "Type continue").
import { describe, expect, it } from "vitest";
import { clearVinciAutomationStop, requestVinciAutomationStop } from "../../../../../vinci/extensions/lib/control.ts";
import { clearVinciHardStop } from "../../../../../vinci/extensions/lib/hard-stop.ts";
import { resetVinciSourceOwnership } from "../../../../../vinci/extensions/lib/source-ownership-state.ts";
import { resetVinciVerificationState } from "../../../../../vinci/extensions/lib/verification-state.ts";
import loopbreak from "../../../../../vinci/extensions/vinci-loopbreak.ts";
import renderExtension from "../../../../../vinci/extensions/vinci-render.ts";
import verification from "../../../../../vinci/extensions/vinci-verification.ts";
import type { ToolDefinition } from "../../../src/core/extensions/types.ts";
import { createEditTool } from "../../../src/core/tools/edit.ts";
import { createWriteTool } from "../../../src/core/tools/write.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";

const stripAnsi = (text: string) => text.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "");

function createLoopbreakFixture() {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const controls: Array<{ customType: string; content: string }> = [];
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd: process.cwd(),
		sessionManager: { getSessionId: () => "session-357", getBranch: () => [] },
		ui: { notify() {} },
		abort() {},
	};
	loopbreak({
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			if (!handlers[name]) handlers[name] = [];
			handlers[name].push(fn);
		},
		sendMessage(msg: { customType?: string; content?: string }) {
			if (msg?.content) controls.push({ customType: msg.customType ?? "", content: msg.content });
		},
	} as never);
	const emit = async (name: string, event: unknown) => {
		let out: unknown;
		for (const fn of handlers[name] ?? []) out = await fn(event, ctx);
		return out;
	};
	return { emit, controls };
}

function createVerificationFixture() {
	const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
	const ctx = {
		hasUI: false,
		mode: "tui",
		cwd: process.cwd(),
		sessionManager: { getSessionId: () => "session-357-verify", getBranch: () => [] },
		ui: { notify() {} },
		abort() {},
	};
	verification({
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			if (!handlers[name]) handlers[name] = [];
			handlers[name].push(fn);
		},
		sendMessage() {},
		registerCommand() {},
		registerTool() {},
		appendEntry() {},
	} as never);
	const emit = async (name: string, event: unknown) => {
		let out: unknown;
		for (const fn of handlers[name] ?? []) out = await fn(event, ctx);
		return out;
	};
	return { emit };
}

describe("Issue #357: CLI-109 acceptance UX defects", () => {
	it("repeat steer does not say '3 times' when blocked on the 2nd call or 3rd call", async () => {
		clearVinciAutomationStop();
		clearVinciHardStop("session-357");
		resetVinciVerificationState();
		resetVinciSourceOwnership();

		const failedRun = createLoopbreakFixture();
		await failedRun.emit("before_agent_start", { prompt: "Check git status" });
		const cmd = { command: "git status --porcelain" };
		expect(await failedRun.emit("tool_call", { toolName: "bash", input: cmd })).toBeUndefined();
		await failedRun.emit("tool_result", {
			toolName: "bash",
			input: cmd,
			isError: true,
			content: [{ type: "text", text: "fatal: not a git repository\nCommand exited with code 128" }],
		});
		const blockedSecond = (await failedRun.emit("tool_call", { toolName: "bash", input: cmd })) as {
			block?: boolean;
		};
		expect(blockedSecond?.block).toBe(true);
		const secondSteer = failedRun.controls.find((c) => c.customType === "vinci-loop-reframe")?.content ?? "";
		expect(secondSteer).toContain("already run this exact step");
		expect(secondSteer).not.toMatch(/\b3 times\b/);
		expect(secondSteer).not.toMatch(/\b2 times\b/);

		const thirdCallRun = createLoopbreakFixture();
		await thirdCallRun.emit("before_agent_start", { prompt: "Check git status" });
		expect(await thirdCallRun.emit("tool_call", { toolName: "bash", input: cmd })).toBeUndefined();
		await thirdCallRun.emit("tool_result", {
			toolName: "bash",
			input: cmd,
			isError: false,
			content: [{ type: "text", text: "" }],
		});
		expect(await thirdCallRun.emit("tool_call", { toolName: "bash", input: cmd })).toBeUndefined();
		await thirdCallRun.emit("tool_result", {
			toolName: "bash",
			input: cmd,
			isError: false,
			content: [{ type: "text", text: "" }],
		});
		const blockedThird = (await thirdCallRun.emit("tool_call", { toolName: "bash", input: cmd })) as {
			block?: boolean;
		};
		expect(blockedThird?.block).toBe(true);
		const thirdSteer = thirdCallRun.controls.find((c) => c.customType === "vinci-loop-reframe")?.content ?? "";
		expect(thirdSteer).toContain("2 times");
		expect(thirdSteer).not.toMatch(/\b3 times\b/);
	});

	it("refused edit and write rows show their guard category when collapsed", () => {
		initTheme("dark", false);
		const renderers = new Map<string, ToolDefinition["renderResult"]>();
		renderExtension({
			on() {},
			registerTool(def: ToolDefinition) {
				renderers.set(def.name, def.renderResult);
			},
		} as never);

		const editComp = new ToolExecutionComponent(
			"edit",
			"call-edit-cap",
			{ path: "sub/tracked.js", oldText: "a", newText: "b" },
			{},
			{
				name: "edit",
				label: "edit",
				description: "edit",
				parameters: createEditTool(process.cwd()).parameters,
				execute: async () => ({ content: [], details: {} }),
				renderResult: renderers.get("edit"),
			},
			{ requestRender() {} } as never,
			process.cwd(),
		);
		editComp.setExpanded(false);
		editComp.updateResult(
			{
				content: [
					{
						type: "text",
						text: "Vinci reached the limit of 25 actions allowed in one turn before finishing. Type continue to start a fresh turn on the same task.",
					},
				],
				details: { vinciBlocked: true },
				isError: true,
			},
			false,
		);
		expect(stripAnsi(editComp.render(120).join("\n"))).toContain("didn't work (action limit) · ctrl+o to see why");

		const writeComp = new ToolExecutionComponent(
			"write",
			"call-write-plan",
			{ path: "PLAN.md", content: "# Plan" },
			{},
			{
				name: "write",
				label: "write",
				description: "write",
				parameters: createWriteTool(process.cwd()).parameters,
				execute: async () => ({ content: [], details: {} }),
				renderResult: renderers.get("write"),
			},
			{ requestRender() {} } as never,
			process.cwd(),
		);
		writeComp.setExpanded(false);
		writeComp.updateResult(
			{
				content: [{ type: "text", text: "Plan mode is active — do not write files." }],
				details: { vinciBlocked: true },
				isError: true,
			},
			false,
		);
		expect(stripAnsi(writeComp.render(120).join("\n"))).toContain("didn't work (plan mode) · ctrl+o to see why");

		const plainEditComp = new ToolExecutionComponent(
			"edit",
			"call-edit-plain-err",
			{ path: "sub/tracked.js", oldText: "missing", newText: "b" },
			{},
			{
				name: "edit",
				label: "edit",
				description: "edit",
				parameters: createEditTool(process.cwd()).parameters,
				execute: async () => ({ content: [], details: {} }),
				renderResult: renderers.get("edit"),
			},
			{ requestRender() {} } as never,
			process.cwd(),
		);
		plainEditComp.setExpanded(false);
		plainEditComp.updateResult(
			{
				content: [{ type: "text", text: "Could not find the exact text in sub/tracked.js." }],
				details: {},
				isError: true,
			},
			false,
		);
		expect(stripAnsi(plainEditComp.render(120).join("\n"))).toContain("didn't work · ctrl+o to see why");
	});

	it("action-cap stop offers only 'Type continue' and omits the second 'try again' remedy", async () => {
		const { emit } = createVerificationFixture();
		const assistant = (text: string) => ({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text }],
		});

		try {
			await emit("session_start", { type: "session_start" });
			await emit("tool_result", {
				toolName: "edit",
				input: { path: "sub/tracked.js" },
				isError: false,
				content: [{ type: "text", text: "Applied changes" }],
			});
			await emit("tool_result", {
				toolName: "bash",
				input: { command: "node --test test/add.test.mjs" },
				isError: true,
				content: [{ type: "text", text: "1 failing\nCommand exited with code 1" }],
			});
			requestVinciAutomationStop(
				"Vinci reached the limit of 25 actions allowed in one turn before finishing. Type continue to start a fresh turn on the same task.",
			);
			const capRes = (await emit("message_end", {
				type: "message_end",
				message: assistant("Stopping at the limit."),
			})) as { message?: { content: Array<{ text?: string }> } };
			const capText = capRes?.message?.content.at(-1)?.text ?? "";
			expect(capText).toMatch(/^Blocked:/m);
			expect(capText).toContain("Type continue to start a fresh turn on the same task.");
			expect(capText).not.toContain("try again");
			expect(capText).not.toContain("To move forward");

			clearVinciAutomationStop();
			await emit("session_start", { type: "session_start" });
			await emit("tool_result", {
				toolName: "edit",
				input: { path: "sub/tracked.js" },
				isError: false,
				content: [{ type: "text", text: "Applied changes" }],
			});
			requestVinciAutomationStop("Vinci was repeating the same invalid edit call.");
			const otherRes = (await emit("message_end", {
				type: "message_end",
				message: assistant("Stopping."),
			})) as { message?: { content: Array<{ text?: string }> } };
			const otherText = otherRes?.message?.content.at(-1)?.text ?? "";
			expect(otherText).toContain("Why I stopped: Vinci was repeating the same invalid edit call.");
			expect(otherText).toContain("say “try again”");
		} finally {
			clearVinciAutomationStop();
		}
	});
});
