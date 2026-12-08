import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { Container, setKeybindings, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { VinciLines } from "../../../src/cli/vinci-lines.ts";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import type { SessionEntry } from "../../../src/core/session-manager.ts";
import { AssistantMessageComponent } from "../../../src/modes/interactive/components/assistant-message.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import {
	formatAggregatedToolTitle,
	isAggregatableTool,
	ToolExecutionGroupComponent,
} from "../../../src/modes/interactive/components/tool-group.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { runVinciPlainMode } from "../../../src/modes/vinci-plain-mode.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
	},
};

type RenderSessionItems = (
	this: RenderSessionContextThis,
	items: AgentMessage[],
	options?: { updateFooter?: boolean; populateHistory?: boolean },
) => void;

type RenderSessionEntries = (
	this: RenderSessionContextThis,
	entries: SessionEntry[],
	options?: { updateFooter?: boolean; populateHistory?: boolean },
) => void;

type HandleEvent = (this: RenderSessionContextThis, event: AgentSessionEvent) => Promise<void>;

type RenderSessionContextThis = {
	pendingTools: Map<string, ToolExecutionComponent>;
	chatContainer: Container;
	footer: { invalidate(): void };
	ui: TUI;
	settingsManager: {
		getShowImages(): boolean;
		getImageWidthCells(): number;
	};
	sessionManager: { getCwd(): string };
	session: { retryAttempt: number };
	toolOutputExpanded: boolean;
	plainMode: boolean;
	isInitialized: boolean;
	updateEditorBorderColor(): void;
	getRegisteredToolDefinition(toolName: string): undefined;
	addMessageToChat(message: AgentMessage, options?: { populateHistory?: boolean }): void;
	renderSessionItems: RenderSessionItems;
};

function createFakeUi(): TUI {
	return { requestRender: vi.fn() } as unknown as TUI;
}

function createFakeInteractiveModeThis(): RenderSessionContextThis {
	const chatContainer = new Container();
	return {
		pendingTools: new Map<string, ToolExecutionComponent>(),
		chatContainer,
		footer: { invalidate: vi.fn() },
		ui: createFakeUi(),
		settingsManager: {
			getShowImages: () => false,
			getImageWidthCells: () => 60,
		},
		sessionManager: { getCwd: () => process.cwd() },
		session: { retryAttempt: 0 },
		toolOutputExpanded: false,
		plainMode: false,
		isInitialized: true,
		updateEditorBorderColor: vi.fn(),
		getRegisteredToolDefinition: (_toolName: string) => undefined,
		renderSessionItems: (InteractiveMode.prototype as unknown as { renderSessionItems: RenderSessionItems })
			.renderSessionItems,
		addMessageToChat(message: AgentMessage) {
			if (message.role === "assistant") {
				chatContainer.addChild(new AssistantMessageComponent(message, false));
			}
		},
	};
}

function createAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "test-api",
		provider: "test-provider",
		model: "test-model",
		usage: EMPTY_USAGE,
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function createToolResult(toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: Date.now(),
	};
}

function createSessionEntries(messages: AgentMessage[]): SessionEntry[] {
	let parentId: string | null = null;
	return messages.map((message, index) => {
		const entry: SessionEntry = {
			type: "message",
			id: `entry-${index}`,
			parentId,
			timestamp: new Date().toISOString(),
			message,
		};
		parentId = entry.id;
		return entry;
	});
}

function makeReadTool(ui: TUI, id: string, filePath: string): ToolExecutionComponent {
	return new ToolExecutionComponent("read", id, { path: filePath }, {}, undefined, ui, process.cwd());
}

describe("CLI-46 (#197): consecutive tool-call aggregation", () => {
	const originalVinciCode = process.env.VINCI_CODE;
	const originalVinciPlain = process.env.VINCI_PLAIN;
	const originalVinciAscii = process.env.VINCI_ASCII;

	beforeAll(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		if (originalVinciCode === undefined) delete process.env.VINCI_CODE;
		else process.env.VINCI_CODE = originalVinciCode;
		if (originalVinciPlain === undefined) delete process.env.VINCI_PLAIN;
		else process.env.VINCI_PLAIN = originalVinciPlain;
		if (originalVinciAscii === undefined) delete process.env.VINCI_ASCII;
		else process.env.VINCI_ASCII = originalVinciAscii;
	});

	test("aggregates read-only exploration tools only, never mutating or shell tools", () => {
		expect(isAggregatableTool("read")).toBe(true);
		expect(isAggregatableTool("grep")).toBe(true);
		expect(isAggregatableTool("find")).toBe(true);
		expect(isAggregatableTool("ls")).toBe(true);
		expect(isAggregatableTool("bash")).toBe(false);
		expect(isAggregatableTool("edit")).toBe(false);
		expect(isAggregatableTool("write")).toBe(false);
		expect(formatAggregatedToolTitle("read", 6)).toBe("Read 6 files");
		expect(formatAggregatedToolTitle("grep", 3)).toBe("Searched 3 times");
		expect(formatAggregatedToolTitle("ls", 4)).toBe("Inspected 4 folders");
	});

	test("renders 6 consecutive read calls as one aligned row and expands on ctrl+o", () => {
		process.env.VINCI_CODE = "1";
		delete process.env.VINCI_PLAIN;
		delete process.env.VINCI_ASCII;

		const ui = createFakeUi();
		const files = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"];
		const tools = files.map((file, index) => makeReadTool(ui, `r-${index}`, file));
		const group = new ToolExecutionGroupComponent("read", tools[0], ui);

		// Single-item group delegates directly to the single ToolExecutionComponent.
		expect(group.render(100)).toEqual(tools[0].render(100));

		for (let i = 1; i < tools.length; i++) {
			group.addTool(tools[i]);
		}

		// While pending: single row with running glyph.
		const pendingLines = group.render(100);
		expect(pendingLines).toHaveLength(1);
		const pendingPlain = stripAnsi(pendingLines[0]);
		expect(pendingPlain).toContain("Read 6 files");
		expect(pendingPlain).toContain("a.ts, b.ts, c.ts +3 more");
		expect(pendingPlain).toContain("working");
		expect(visibleWidth(pendingLines[0])).toBeLessThanOrEqual(100);

		// Once all 6 finish cleanly: single row with success glyph and expand hint.
		for (const [index, tool] of tools.entries()) {
			tool.updateResult({ content: [{ type: "text", text: `contents of file ${index}` }], isError: false });
		}
		const doneLines = group.render(100);
		expect(doneLines).toHaveLength(1);
		const donePlain = stripAnsi(doneLines[0]);
		expect(donePlain).toMatch(/^\s*[✓+]\s+Read 6 files\s+a\.ts, b\.ts, c\.ts \+3 more/);
		expect(donePlain).toContain("ctrl+o to expand");

		// Narrow width stays strictly 1 line without overflowing.
		const narrowLines = group.render(60);
		expect(narrowLines).toHaveLength(1);
		expect(visibleWidth(narrowLines[0])).toBeLessThanOrEqual(60);

		// Expanding renders every underlying tool call.
		group.setExpanded(true);
		const expandedLines = group.render(100);
		expect(expandedLines.length).toBeGreaterThan(1);
		const expandedPlain = stripAnsi(expandedLines.join("\n"));
		expect(expandedPlain).toContain("contents of file 0");
		expect(expandedPlain).toContain("contents of file 5");

		// Collapsing returns to a single aggregated row.
		group.setExpanded(false);
		expect(group.render(100)).toHaveLength(1);
	});

	test("surfaces an error inside a group on the collapsed row and reveals details when expanded", () => {
		process.env.VINCI_CODE = "1";
		delete process.env.VINCI_PLAIN;
		delete process.env.VINCI_ASCII;

		const ui = createFakeUi();
		const files = ["src/a.ts", "src/b.ts", "src/missing.ts", "src/d.ts"];
		const tools = files.map((file, index) => makeReadTool(ui, `err-${index}`, file));
		const group = new ToolExecutionGroupComponent("read", tools[0], ui);
		for (let i = 1; i < tools.length; i++) {
			group.addTool(tools[i]);
		}

		tools[0].updateResult({ content: [{ type: "text", text: "ok a" }], isError: false });
		tools[1].updateResult({ content: [{ type: "text", text: "ok b" }], isError: false });
		tools[2].updateResult({ content: [{ type: "text", text: "ENOENT: missing.ts" }], isError: true });
		tools[3].updateResult({ content: [{ type: "text", text: "ok d" }], isError: false });

		const collapsed = group.render(100);
		expect(collapsed).toHaveLength(1);
		const plain = stripAnsi(collapsed[0]);
		expect(plain).toMatch(/^\s*[✕x]\s+Read 4 files/);
		expect(plain).not.toContain("✓");
		expect(plain).toContain("1 failed (missing.ts)");
		expect(plain).toContain("ctrl+o to see why");

		group.setExpanded(true);
		const expandedPlain = stripAnsi(group.render(100).join("\n"));
		expect(expandedPlain).toContain("ENOENT: missing.ts");
	});

	test("sanitizes terminal escapes, masks credentials before basename extraction, and emits pure ASCII in plain mode", () => {
		process.env.VINCI_CODE = "1";
		process.env.VINCI_PLAIN = "1";

		const ui = createFakeUi();
		// Short assignment secret (< 28 chars) so truncation alone cannot hide the secret body.
		const first = new ToolExecutionComponent(
			"grep",
			"g-1",
			{ pattern: "api_key=TopSecret99" },
			{},
			undefined,
			ui,
			process.cwd(),
		);
		const second = new ToolExecutionComponent(
			"grep",
			"g-2",
			{ pattern: "safe\x1b]0;hijack\x07term" },
			{},
			undefined,
			ui,
			process.cwd(),
		);
		first.updateResult({ content: [{ type: "text", text: "1 match" }], isError: false });
		second.updateResult({ content: [{ type: "text", text: "2 matches" }], isError: false });

		const grepGroup = new ToolExecutionGroupComponent("grep", first, ui);
		grepGroup.addTool(second);
		const grepLines = grepGroup.render(120);
		expect(grepLines).toHaveLength(1);
		expect(grepLines[0]).toContain("<redacted>");
		expect(grepLines[0]).not.toContain("TopSecret99");
		expect(grepLines[0]).not.toContain("hijack");
		expect(grepLines[0]).not.toMatch(/\x1b|[^\x00-\x7f]/);
		expect(grepLines[0]).toContain("Searched 2 times");

		// Path whose credential spans a path separator MUST be masked BEFORE basename extraction
		// (if leafName ran first, "SecretTail99" would escape masking completely).
		const read1 = makeReadTool(ui, "sec-1", "token=abc/SecretTail99");
		const read2 = makeReadTool(ui, "sec-2", "api_key=part1/OtherTail88");
		read1.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		read2.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		const readGroup = new ToolExecutionGroupComponent("read", read1, ui);
		readGroup.addTool(read2);
		const readLine = readGroup.render(120)[0];
		expect(readLine).toContain("<redacted>");
		expect(readLine).not.toContain("SecretTail99");
		expect(readLine).not.toContain("OtherTail88");
	});

	test("reflects remapped app.tools.expand keybinding in the collapsed hint", () => {
		process.env.VINCI_CODE = "1";
		delete process.env.VINCI_PLAIN;
		delete process.env.VINCI_ASCII;

		setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+e" }));
		try {
			const ui = createFakeUi();
			const first = makeReadTool(ui, "kb-1", "src/a.ts");
			const second = makeReadTool(ui, "kb-2", "src/b.ts");
			first.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
			second.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
			const group = new ToolExecutionGroupComponent("read", first, ui);
			group.addTool(second);
			const okLine = stripAnsi(group.render(120)[0]);
			expect(okLine).toContain("ctrl+e to expand");
			expect(okLine).not.toContain("ctrl+o");

			second.updateResult({ content: [{ type: "text", text: "err" }], isError: true });
			const errLine = stripAnsi(group.render(120)[0]);
			expect(errLine).toContain("ctrl+e to see why");
			expect(errLine).not.toContain("ctrl+o");
		} finally {
			setKeybindings(new KeybindingsManager());
		}
	});

	test("late narration arriving after a streamed toolCall splits the tool out of the prior group to match replay", async () => {
		process.env.VINCI_CODE = "1";
		delete process.env.VINCI_PLAIN;
		delete process.env.VINCI_ASCII;

		const fakeThis = {
			...createFakeInteractiveModeThis(),
			streamingComponent: undefined as AssistantMessageComponent | undefined,
			streamingMessage: undefined as AssistantMessage | undefined,
			hideThinkingBlock: false,
			hiddenThinkingLabel: "Thinking...",
			outputPad: 1,
			getMarkdownThemeWithSettings: () => ({}),
		};
		const handleEvent = (InteractiveMode.prototype as unknown as { handleEvent: HandleEvent }).handleEvent;

		// Turn 1: one completed read call.
		await handleEvent.call(fakeThis, {
			type: "tool_execution_start",
			toolCallId: "t1-r1",
			toolName: "read",
			args: { path: "src/first.ts" },
		});
		await handleEvent.call(fakeThis, {
			type: "tool_execution_end",
			toolCallId: "t1-r1",
			toolName: "read",
			result: { content: [{ type: "text", text: "ok" }], details: undefined },
			isError: false,
		});

		// Turn 2: mixed tools (read, grep, read) stream BEFORE text narration.
		const turn2ToolOnly = createAssistantMessage([
			{ type: "toolCall", id: "t2-r2", name: "read", arguments: { path: "src/second.ts" } },
			{ type: "toolCall", id: "t2-g1", name: "grep", arguments: { pattern: "foo" } },
			{ type: "toolCall", id: "t2-r3", name: "read", arguments: { path: "src/third.ts" } },
		]);
		const streamComp = new AssistantMessageComponent(turn2ToolOnly, false);
		fakeThis.streamingComponent = streamComp;
		fakeThis.chatContainer.addChild(streamComp);
		await handleEvent.call(fakeThis, {
			type: "message_update",
			message: turn2ToolOnly,
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: turn2ToolOnly.content[0] as never,
				partial: turn2ToolOnly,
			},
		});

		// Late narration arrives in the same assistant turn: tools must detach and preserve exact
		// original order (read, grep, read) after narration — matching session replay.
		const turn2WithText = createAssistantMessage([
			{ type: "text", text: "Checking the second file next." },
			{ type: "toolCall", id: "t2-r2", name: "read", arguments: { path: "src/second.ts" } },
			{ type: "toolCall", id: "t2-g1", name: "grep", arguments: { pattern: "foo" } },
			{ type: "toolCall", id: "t2-r3", name: "read", arguments: { path: "src/third.ts" } },
		]);
		await handleEvent.call(fakeThis, {
			type: "message_update",
			message: turn2WithText,
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "Checking the second file next.",
				partial: turn2WithText,
			},
		});

		const groups = fakeThis.chatContainer.children.filter(
			(child): child is ToolExecutionGroupComponent => child instanceof ToolExecutionGroupComponent,
		);
		expect(groups.map((group) => [group.toolName, group.size])).toEqual([
			["read", 1],
			["read", 1],
			["grep", 1],
			["read", 1],
		]);
		const streamIdx = fakeThis.chatContainer.children.indexOf(streamComp);
		expect(fakeThis.chatContainer.children.indexOf(groups[0])).toBeLessThan(streamIdx);
		expect(fakeThis.chatContainer.children.indexOf(groups[1])).toBeGreaterThan(streamIdx);
		expect(fakeThis.chatContainer.children.indexOf(groups[2])).toBeGreaterThan(
			fakeThis.chatContainer.children.indexOf(groups[1]),
		);
		expect(fakeThis.chatContainer.children.indexOf(groups[3])).toBeGreaterThan(
			fakeThis.chatContainer.children.indexOf(groups[2]),
		);
	});

	test("runVinciPlainMode emits a pure-ASCII aggregated row for consecutive read-only tool calls", async () => {
		process.env.VINCI_CODE = "1";
		process.env.VINCI_PLAIN = "1";

		let subscriber: ((event: AgentSessionEvent) => void) | undefined;
		const written: string[] = [];
		const writeSpy = vi.spyOn(VinciLines.prototype, "write").mockImplementation((line) => {
			written.push(line);
		});
		const askSpy = vi.spyOn(VinciLines.prototype, "ask").mockImplementation(async () => undefined);

		const fakeSession = {
			sessionManager: {
				getCwd: () => process.cwd(),
				getEntries: () => [{ type: "message" }],
			},
			settingsManager: { areOtherProvidersExplicitlyDisabled: () => false },
			model: { name: "Vinci", id: "vinci" },
			agent: { waitForIdle: async () => {} },
			bindExtensions: async () => {},
			subscribe: (cb: (event: AgentSessionEvent) => void) => {
				subscriber = cb;
				return () => {
					subscriber = undefined;
				};
			},
			prompt: async () => {
				subscriber?.({
					type: "tool_execution_start",
					toolCallId: "p1",
					toolName: "read",
					args: { path: "src/a.ts" },
				});
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "p1",
					toolName: "read",
					result: { content: [{ type: "text", text: "ok" }], details: undefined },
					isError: false,
				});
				subscriber?.({
					type: "tool_execution_start",
					toolCallId: "p2",
					toolName: "read",
					args: { path: "src/missing.ts" },
				});
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "p2",
					toolName: "read",
					result: { content: [{ type: "text", text: "ENOENT" }], details: undefined },
					isError: true,
				});
				subscriber?.({
					type: "tool_execution_start",
					toolCallId: "p3",
					toolName: "read",
					args: { path: "src/c.ts" },
				});
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "p3",
					toolName: "read",
					result: { content: [{ type: "text", text: "ok" }], details: undefined },
					isError: false,
				});
				subscriber?.({ type: "agent_end", messages: [], willRetry: false });
			},
			abort: async () => {},
			reload: async () => {},
			navigateTree: async () => ({ cancelled: false }),
			dispose: () => {},
		};
		const fakeRuntime = {
			session: fakeSession,
			setRebindSession: () => {},
			newSession: async () => ({ cancelled: false }),
			fork: async () => ({ cancelled: false }),
			switchSession: async () => ({ cancelled: false }),
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;

		try {
			await runVinciPlainMode(fakeRuntime, {
				agentDir: process.cwd(),
				initialMessage: "Inspect files",
				messages: [],
			});
		} finally {
			writeSpy.mockRestore();
			askSpy.mockRestore();
		}

		const output = written.join("\n");
		expect(output).toContain("x Read 3 files");
		expect(output).toContain("1 failed (missing.ts)");
		expect(output).not.toMatch(/\x1b|[^\x00-\x7f]/);
	});

	test("runVinciPlainMode groups by start order even when parallel tool calls finish out of order", async () => {
		process.env.VINCI_CODE = "1";
		process.env.VINCI_PLAIN = "1";

		let subscriber: ((event: AgentSessionEvent) => void) | undefined;
		const written: string[] = [];
		const writeSpy = vi.spyOn(VinciLines.prototype, "write").mockImplementation((line) => {
			written.push(line);
		});
		const askSpy = vi.spyOn(VinciLines.prototype, "ask").mockImplementation(async () => undefined);

		const fakeSession = {
			sessionManager: {
				getCwd: () => process.cwd(),
				getEntries: () => [{ type: "message" }],
			},
			settingsManager: { areOtherProvidersExplicitlyDisabled: () => false },
			model: { name: "Vinci", id: "vinci" },
			agent: { waitForIdle: async () => {} },
			bindExtensions: async () => {},
			subscribe: (cb: (event: AgentSessionEvent) => void) => {
				subscriber = cb;
				return () => {
					subscriber = undefined;
				};
			},
			prompt: async () => {
				// Sequence 1: read1, read2, grep1 start in parallel; grep1 finishes FIRST.
				// read1 + read2 must STILL emit "+ Read 2 files".
				subscriber?.({
					type: "tool_execution_start",
					toolCallId: "a1",
					toolName: "read",
					args: { path: "src/a.ts" },
				});
				subscriber?.({
					type: "tool_execution_start",
					toolCallId: "a2",
					toolName: "read",
					args: { path: "src/b.ts" },
				});
				subscriber?.({ type: "tool_execution_start", toolCallId: "g1", toolName: "grep", args: { pattern: "x" } });
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "g1",
					toolName: "grep",
					result: { content: [{ type: "text", text: "ok" }], details: undefined },
					isError: false,
				});
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "a1",
					toolName: "read",
					result: { content: [{ type: "text", text: "ok" }], details: undefined },
					isError: false,
				});
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "a2",
					toolName: "read",
					result: { content: [{ type: "text", text: "ok" }], details: undefined },
					isError: false,
				});

				// Sequence 2: read3, grep2, read4 start in parallel; read3 & read4 finish BEFORE grep2.
				// They are separated by grep2 in start order and must NOT merge into a single group.
				subscriber?.({
					type: "tool_execution_start",
					toolCallId: "b1",
					toolName: "read",
					args: { path: "src/c.ts" },
				});
				subscriber?.({ type: "tool_execution_start", toolCallId: "g2", toolName: "grep", args: { pattern: "y" } });
				subscriber?.({
					type: "tool_execution_start",
					toolCallId: "b2",
					toolName: "read",
					args: { path: "src/d.ts" },
				});
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "b1",
					toolName: "read",
					result: { content: [{ type: "text", text: "ok" }], details: undefined },
					isError: false,
				});
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "b2",
					toolName: "read",
					result: { content: [{ type: "text", text: "ok" }], details: undefined },
					isError: false,
				});
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "g2",
					toolName: "grep",
					result: { content: [{ type: "text", text: "ok" }], details: undefined },
					isError: false,
				});
				subscriber?.({ type: "agent_end", messages: [], willRetry: false });
			},
			abort: async () => {},
			reload: async () => {},
			navigateTree: async () => ({ cancelled: false }),
			dispose: () => {},
		};
		const fakeRuntime = {
			session: fakeSession,
			setRebindSession: () => {},
			newSession: async () => ({ cancelled: false }),
			fork: async () => ({ cancelled: false }),
			switchSession: async () => ({ cancelled: false }),
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;

		try {
			await runVinciPlainMode(fakeRuntime, {
				agentDir: process.cwd(),
				initialMessage: "Parallel reads",
				messages: [],
			});
		} finally {
			writeSpy.mockRestore();
			askSpy.mockRestore();
		}

		const readGroupLines = written.filter((line) => line.includes("Read 2 files"));
		expect(readGroupLines).toHaveLength(1);
		expect(readGroupLines[0]).toContain("a.ts, b.ts");
		expect(written.join("\n")).not.toContain("c.ts, d.ts");
	});

	test("InteractiveMode groups consecutive same-kind calls across tool-only turns and breaks on narration or different kinds", async () => {
		process.env.VINCI_CODE = "1";
		delete process.env.VINCI_PLAIN;
		delete process.env.VINCI_ASCII;

		const fakeThis = createFakeInteractiveModeThis();
		const renderSessionEntries = (
			InteractiveMode.prototype as unknown as { renderSessionEntries: RenderSessionEntries }
		).renderSessionEntries;

		const messages: AgentMessage[] = [
			createAssistantMessage([
				{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/a.ts" } },
				{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/b.ts" } },
			]),
			createToolResult("r1", "read", "alpha"),
			createToolResult("r2", "read", "beta"),
			// Tool-only assistant turn (no narration) continues the same read group.
			createAssistantMessage([{ type: "toolCall", id: "r3", name: "read", arguments: { path: "src/c.ts" } }]),
			createToolResult("r3", "read", "gamma"),
			// Narration breaks the group.
			createAssistantMessage([
				{ type: "text", text: "Now checking a different file." },
				{ type: "toolCall", id: "r4", name: "read", arguments: { path: "src/d.ts" } },
			]),
			createToolResult("r4", "read", "delta"),
			// Mutating tools never aggregate.
			createAssistantMessage([
				{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/a.ts" } },
				{ type: "toolCall", id: "e2", name: "edit", arguments: { path: "src/b.ts" } },
			]),
			createToolResult("e1", "edit", "edited a"),
			createToolResult("e2", "edit", "edited b"),
		];

		renderSessionEntries.call(fakeThis, createSessionEntries(messages));

		const groups = fakeThis.chatContainer.children.filter(
			(child): child is ToolExecutionGroupComponent => child instanceof ToolExecutionGroupComponent,
		);
		expect(groups).toHaveLength(2);
		expect(groups[0].size).toBe(3);
		expect(groups[1].size).toBe(1);

		const standaloneTools = fakeThis.chatContainer.children.filter(
			(child): child is ToolExecutionComponent => child instanceof ToolExecutionComponent,
		);
		expect(standaloneTools).toHaveLength(2);

		const rendered = stripAnsi(fakeThis.chatContainer.render(100).join("\n"));
		expect(rendered).toContain("Read 3 files");
		expect(rendered).toContain("Now checking a different file.");
	});

	test("InteractiveMode live tool_execution events update the aggregated group in place", async () => {
		process.env.VINCI_CODE = "1";
		delete process.env.VINCI_PLAIN;
		delete process.env.VINCI_ASCII;

		const fakeThis = createFakeInteractiveModeThis();
		const handleEvent = (InteractiveMode.prototype as unknown as { handleEvent: HandleEvent }).handleEvent;

		await handleEvent.call(fakeThis, {
			type: "tool_execution_start",
			toolCallId: "live-1",
			toolName: "read",
			args: { path: "src/one.ts" },
		});
		await handleEvent.call(fakeThis, {
			type: "tool_execution_start",
			toolCallId: "live-2",
			toolName: "read",
			args: { path: "src/two.ts" },
		});

		const groups = fakeThis.chatContainer.children.filter(
			(child): child is ToolExecutionGroupComponent => child instanceof ToolExecutionGroupComponent,
		);
		expect(groups).toHaveLength(1);
		expect(groups[0].size).toBe(2);
		expect(stripAnsi(groups[0].render(100)[0])).toContain("Read 2 files");

		await handleEvent.call(fakeThis, {
			type: "tool_execution_end",
			toolCallId: "live-1",
			toolName: "read",
			result: { content: [{ type: "text", text: "ok" }], details: undefined },
			isError: false,
		});
		await handleEvent.call(fakeThis, {
			type: "tool_execution_end",
			toolCallId: "live-2",
			toolName: "read",
			result: { content: [{ type: "text", text: "missing" }], details: undefined },
			isError: true,
		});

		const after = stripAnsi(groups[0].render(100)[0]);
		expect(after).toContain("Read 2 files");
		expect(after).toContain("1 failed (two.ts)");
	});

	test("leaves upstream non-Vinci tool rendering ungrouped when VINCI_CODE is not 1", async () => {
		delete process.env.VINCI_CODE;
		const fakeThis = createFakeInteractiveModeThis();
		const handleEvent = (InteractiveMode.prototype as unknown as { handleEvent: HandleEvent }).handleEvent;

		await handleEvent.call(fakeThis, {
			type: "tool_execution_start",
			toolCallId: "u-1",
			toolName: "read",
			args: { path: "src/one.ts" },
		});
		await handleEvent.call(fakeThis, {
			type: "tool_execution_start",
			toolCallId: "u-2",
			toolName: "read",
			args: { path: "src/two.ts" },
		});

		expect(
			fakeThis.chatContainer.children.filter((child) => child instanceof ToolExecutionGroupComponent),
		).toHaveLength(0);
		expect(fakeThis.chatContainer.children.filter((child) => child instanceof ToolExecutionComponent)).toHaveLength(
			2,
		);
	});
});
