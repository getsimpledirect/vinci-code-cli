import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { Container, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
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

	test("sanitizes terminal escapes, masks secrets, and emits pure ASCII in plain mode", () => {
		process.env.VINCI_CODE = "1";
		process.env.VINCI_PLAIN = "1";

		const ui = createFakeUi();
		const first = new ToolExecutionComponent(
			"grep",
			"g-1",
			{ pattern: "sk-proj-abcdefghijklmnopqrstuvwxyz123456" },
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

		const group = new ToolExecutionGroupComponent("grep", first, ui);
		group.addTool(second);
		const lines = group.render(120);
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz123456");
		expect(lines[0]).not.toContain("hijack");
		expect(lines[0]).not.toMatch(/\x1b|[^\x00-\x7f]/);
		expect(lines[0]).toContain("Searched 2 times");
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
