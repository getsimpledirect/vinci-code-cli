import { type Component, Container, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { vinciAscii, vinciPlainPresentation } from "../../../../../../vinci/extensions/lib/cli-presentation.ts";
import { vinciMaskEnabled, vinciMaskSecrets } from "../../../core/vinci-mask-secrets.ts";
import { sanitizeTerminalLabel } from "../../../terminal-utils.ts";
import { theme } from "../theme/theme.ts";
import { keyText } from "./keybinding-hints.ts";
import type { ToolExecutionComponent } from "./tool-execution.ts";

/** Read-only exploration tools whose consecutive calls collapse into a single timeline row. */
const AGGREGATABLE_TOOLS = new Set(["read", "grep", "find", "ls"]);

const DETAIL_COLUMN_WIDTH = 22;
const TARGET_LABEL_MAX = 28;
const MAX_SHOWN_TARGETS = 3;
const MAX_SHOWN_FAILED_TARGETS = 2;

export function isAggregatableTool(toolName: string): boolean {
	return AGGREGATABLE_TOOLS.has(toolName);
}

function stringArg(args: Record<string, unknown>, key: string): string {
	const value = args[key];
	return typeof value === "string" ? value : "";
}

function leafName(pathValue: string): string {
	const trimmed = pathValue.trim();
	if (!trimmed) return "";
	const parts = trimmed.split(/[\\/]/).filter(Boolean);
	return parts.at(-1) ?? trimmed;
}

function maskAndSanitizeFull(raw: string): string {
	const sanitized = sanitizeTerminalLabel(raw, Number.MAX_SAFE_INTEGER).replace(/\s+/g, " ").trim();
	if (!sanitized) return "";
	return vinciMaskEnabled() ? vinciMaskSecrets(sanitized) : sanitized;
}

function finalizeTarget(maskedValue: string, ascii: boolean): string {
	const reMasked = vinciMaskEnabled() ? vinciMaskSecrets(maskedValue) : maskedValue;
	const limited = sanitizeTerminalLabel(reMasked, TARGET_LABEL_MAX);
	if (!ascii) return limited;
	return limited
		.replaceAll("…", "...")
		.replaceAll("‹", "<")
		.replaceAll("›", ">")
		.replace(/[^\x20-\x7e]/g, "");
}

/**
 * Extract a display-safe target label. Masks secrets against the FULL raw argument BEFORE
 * splitting path segments so credentials in parent directories, URLs, or key=value prefixes
 * are redacted before basename extraction.
 */
function extractTargetLabel(toolName: string, args: Record<string, unknown>, ascii: boolean): string {
	switch (toolName) {
		case "read":
		case "ls": {
			const safePath = maskAndSanitizeFull(stringArg(args, "path"));
			return safePath ? finalizeTarget(leafName(safePath), ascii) : "";
		}
		case "grep":
		case "find": {
			const query = stringArg(args, "pattern") || stringArg(args, "query");
			if (query) {
				const safeQuery = maskAndSanitizeFull(query);
				return safeQuery ? finalizeTarget(safeQuery, ascii) : "";
			}
			const safePath = maskAndSanitizeFull(stringArg(args, "path"));
			return safePath ? finalizeTarget(leafName(safePath), ascii) : "";
		}
		default:
			return "";
	}
}

export function formatAggregatedToolTitle(toolName: string, count: number): string {
	switch (toolName) {
		case "read":
			return count === 1 ? "Read 1 file" : `Read ${count} files`;
		case "grep":
			return count === 1 ? "Searched 1 time" : `Searched ${count} times`;
		case "find":
			return count === 1 ? "Looked for files" : `Looked for files (${count})`;
		case "ls":
			return count === 1 ? "Inspected 1 folder" : `Inspected ${count} folders`;
		default:
			return `${toolName} (${count})`;
	}
}

function summarizeTargets(targets: string[], maxShown: number): string {
	const clean = targets.filter(Boolean);
	if (clean.length === 0) return "";
	const shown = clean.slice(0, maxShown);
	const remaining = clean.length - shown.length;
	return remaining > 0 ? `${shown.join(", ")} +${remaining} more` : shown.join(", ");
}

export interface PlainToolCallEntry {
	toolName: string;
	args: Record<string, unknown>;
	isError: boolean;
}

/** Format a pure-ASCII summary line for 2+ consecutive read-only tool calls in plain/screen-reader mode. */
export function formatPlainAggregatedToolRow(toolName: string, entries: readonly PlainToolCallEntry[]): string {
	const errorEntries = entries.filter((entry) => entry.isError);
	const errorCount = errorEntries.length;
	const glyph = errorCount > 0 ? "x" : "+";
	const title = formatAggregatedToolTitle(toolName, entries.length);
	const padCount = Math.max(2, DETAIL_COLUMN_WIDTH - visibleWidth(title));
	const gap = " ".repeat(padCount);

	if (errorCount > 0) {
		const failedTargets = summarizeTargets(
			errorEntries.map((entry) => extractTargetLabel(toolName, entry.args, true)),
			MAX_SHOWN_FAILED_TARGETS,
		);
		const detail = failedTargets ? `${errorCount} failed (${failedTargets})` : `${errorCount} failed`;
		return ` ${glyph} ${title}${gap}${detail}`;
	}
	const targetSummary = summarizeTargets(
		entries.map((entry) => extractTargetLabel(toolName, entry.args, true)),
		MAX_SHOWN_TARGETS,
	);
	return targetSummary ? ` ${glyph} ${title}${gap}${targetSummary}` : ` ${glyph} ${title}`;
}

/**
 * Collapses 2+ consecutive same-kind read-only tool calls into one expandable timeline row
 * (for example, "Read 6 files"). A group of 1 delegates directly to its single ToolExecutionComponent
 * so single-call rendering stays unchanged. Expanding (app.tools.expand) renders every underlying tool call.
 */
export class ToolExecutionGroupComponent extends Container {
	readonly toolName: string;
	private readonly tools: ToolExecutionComponent[] = [];
	private readonly ui: TUI;
	private expanded = false;

	constructor(toolName: string, firstTool: ToolExecutionComponent, ui: TUI) {
		super();
		this.toolName = toolName;
		this.ui = ui;
		this.addTool(firstTool);
	}

	get size(): number {
		return this.tools.length;
	}

	getTools(): readonly ToolExecutionComponent[] {
		return this.tools;
	}

	addTool(component: ToolExecutionComponent): void {
		component.setExpanded(this.expanded);
		component.setOnStateChange(() => {
			this.invalidate();
			this.ui.requestRender();
		});
		this.tools.push(component);
		this.invalidate();
	}

	removeTools(toRemove: ReadonlySet<ToolExecutionComponent>): ToolExecutionComponent[] {
		const removed: ToolExecutionComponent[] = [];
		for (let i = this.tools.length - 1; i >= 0; i--) {
			const tool = this.tools[i];
			if (toRemove.has(tool)) {
				this.tools.splice(i, 1);
				tool.setOnStateChange(undefined);
				removed.unshift(tool);
			}
		}
		if (removed.length > 0) {
			this.invalidate();
		}
		return removed;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const tool of this.tools) {
			tool.setExpanded(expanded);
		}
		this.invalidate();
	}

	setShowImages(enabled: boolean): void {
		for (const tool of this.tools) {
			tool.setShowImages(enabled);
		}
		this.invalidate();
	}

	setImageWidthCells(width: number): void {
		for (const tool of this.tools) {
			tool.setImageWidthCells(width);
		}
		this.invalidate();
	}

	override invalidate(): void {
		super.invalidate();
		for (const tool of this.tools) {
			tool.invalidate();
		}
	}

	override render(width: number): string[] {
		if (this.tools.length === 0) {
			return [];
		}
		if (this.tools.length === 1) {
			return this.tools[0].render(width);
		}
		if (this.expanded) {
			const lines: string[] = [];
			for (const tool of this.tools) {
				lines.push(...tool.render(width));
			}
			return lines;
		}
		return [this.renderCollapsedRow(width)];
	}

	private renderCollapsedRow(width: number): string {
		const plain = vinciPlainPresentation();
		const ascii = plain || vinciAscii();
		const sep = ascii ? " - " : " · ";
		const ellipsis = ascii ? "..." : "…";
		const expandKey = keyText("app.tools.expand");

		const errorTools = this.tools.filter((tool) => tool.isError());
		const pendingCount = this.tools.filter((tool) => tool.isPending()).length;
		const errorCount = errorTools.length;

		let glyph: string;
		let glyphColor: "error" | "accent" | "success";
		if (errorCount > 0) {
			glyph = ascii ? "x" : "✕";
			glyphColor = "error";
		} else if (pendingCount > 0) {
			glyph = ascii ? "*" : "●";
			glyphColor = "accent";
		} else {
			glyph = ascii ? "+" : "✓";
			glyphColor = "success";
		}

		const title = formatAggregatedToolTitle(this.toolName, this.tools.length);
		const padCount = Math.max(2, DETAIL_COLUMN_WIDTH - visibleWidth(title));
		const gap = " ".repeat(padCount);

		const detailParts: string[] = [];
		if (errorCount > 0) {
			const failedTargets = summarizeTargets(
				errorTools.map((tool) => extractTargetLabel(this.toolName, tool.getArgs(), ascii)),
				MAX_SHOWN_FAILED_TARGETS,
			);
			const failureText = failedTargets ? `${errorCount} failed (${failedTargets})` : `${errorCount} failed`;
			detailParts.push(plain ? failureText : theme.fg("error", failureText));
			if (pendingCount > 0) {
				detailParts.push(plain ? `working${ellipsis}` : theme.fg("dim", `working${ellipsis}`));
			} else if (expandKey) {
				const hint = `${expandKey} to see why`;
				detailParts.push(plain ? hint : theme.fg("muted", hint));
			}
		} else {
			const targetSummary = summarizeTargets(
				this.tools.map((tool) => extractTargetLabel(this.toolName, tool.getArgs(), ascii)),
				MAX_SHOWN_TARGETS,
			);
			if (targetSummary) {
				detailParts.push(plain ? targetSummary : theme.fg("dim", targetSummary));
			}
			if (pendingCount > 0) {
				detailParts.push(plain ? `working${ellipsis}` : theme.fg("dim", `working${ellipsis}`));
			} else if (expandKey) {
				const hint = `${expandKey} to expand`;
				detailParts.push(plain ? hint : theme.fg("dim", hint));
			}
		}

		const styledSep = plain ? sep : theme.fg("dim", sep);
		const detail = detailParts.join(styledSep);
		const prefix = plain
			? ` ${glyph} ${title}`
			: ` ${theme.fg(glyphColor, glyph)} ${theme.fg("toolTitle", theme.bold(title))}`;
		const line = `${prefix}${gap}${detail}`;
		return truncateToWidth(line, Math.max(1, width), ellipsis);
	}
}

export function isToolExecutionGroup(component: Component): component is ToolExecutionGroupComponent {
	return component instanceof ToolExecutionGroupComponent;
}
