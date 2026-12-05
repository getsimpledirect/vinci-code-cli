import {
	Container,
	type Focusable,
	getKeybindings,
	Markdown,
	type MarkdownTheme,
	type OverlayOptions,
	Spacer,
	Text,
	TruncatedText,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

const OVERLAY_MARGIN = 1;
const FRAME_HEIGHT = 6;

export function getContentOverlayOptions(tui: TUI): OverlayOptions {
	return {
		anchor: "center",
		width: Math.min(100, Math.max(1, tui.terminal.columns - OVERLAY_MARGIN * 2)),
		maxHeight: Math.max(1, tui.terminal.rows - OVERLAY_MARGIN * 2),
		margin: OVERLAY_MARGIN,
	};
}

export class ContentOverlayComponent extends Container implements Focusable {
	readonly acceptsMouseInput = true;
	private readonly tui: TUI;
	private readonly markdown: Markdown;
	private readonly footer: Text | TruncatedText;
	private readonly vinci = process.env.VINCI_CODE === "1";
	private renderWidth: number;
	private readonly onClose: () => void;
	private scrollOffset = 0;
	private contentLineCount = 0;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
	}

	constructor(tui: TUI, title: string, body: string, markdownTheme: MarkdownTheme, onClose: () => void) {
		super();
		this.tui = tui;
		this.renderWidth = tui.terminal.columns;
		this.markdown = new Markdown(body, 1, 0, markdownTheme);
		this.onClose = onClose;
		// [vinci] Never emit mouse-tracking escapes in append-only/plain mode (#194).
		if (tui.mode === "regular" && !tui.appendOnly) tui.terminal.write("\x1b[?1000h\x1b[?1006h");

		const closeKey = keyDisplayText("tui.select.cancel");
		const upKey = keyDisplayText("tui.select.up");
		const downKey = keyDisplayText("tui.select.down");
		const pageUpKey = keyDisplayText("tui.select.pageUp");
		const pageDownKey = keyDisplayText("tui.select.pageDown");

		this.addChild(new DynamicBorder());
		this.addChild(new Text(theme.bold(theme.fg("accent", title)), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.markdown);
		this.addChild(new Spacer(1));
		const vinci = this.vinci;
		const footerText = theme.fg(
			"muted",
			`${upKey}/${downKey} or ${pageUpKey}/${pageDownKey} to scroll${vinci ? "\n" : " · "}Press ${closeKey} to close`,
		);
		// [vinci] Keep closing instructions complete, including when configured key names wrap.
		this.footer = vinci ? new Text(footerText, 1, 0) : new TruncatedText(footerText, 1, 0);
		this.addChild(this.footer);
		this.addChild(new DynamicBorder());
	}

	private shouldCompactFrame(): boolean {
		const maxHeight = Math.max(1, this.tui.terminal.rows - OVERLAY_MARGIN * 2);
		return this.vinci && maxHeight < FRAME_HEIGHT + this.footer.render(this.renderWidth).length;
	}

	dispose(): void {
		if (this.tui.mode === "regular" && !this.tui.appendOnly) this.tui.terminal.write("\x1b[?1000l\x1b[?1006l");
	}

	private getVisibleBodyHeight(): number {
		const maxHeight = Math.max(1, this.tui.terminal.rows - OVERLAY_MARGIN * 2);
		const extraFooterLines = this.footer.render(this.renderWidth).length - 1;
		// [vinci] Reclaim blank spacing first, then give the footer priority over a body minimum.
		const reclaimedSpacing = this.shouldCompactFrame() ? 2 : 0;
		return Math.max(this.vinci ? 0 : 1, maxHeight - FRAME_HEIGHT - extraFooterLines + reclaimedSpacing);
	}

	private scrollBy(delta: number): void {
		const maxOffset = Math.max(0, this.contentLineCount - this.getVisibleBodyHeight());
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset + delta, maxOffset));
		this.tui.requestRender();
	}

	override render(width: number): string[] {
		this.renderWidth = width;
		const bodyLines = this.markdown.render(width);
		const visibleBodyHeight = this.getVisibleBodyHeight();
		this.contentLineCount = bodyLines.length;
		this.scrollOffset = Math.min(this.scrollOffset, Math.max(0, bodyLines.length - visibleBodyHeight));

		const compact = this.shouldCompactFrame();
		const frameLines = this.children.flatMap((child) =>
			child === this.markdown
				? bodyLines.slice(this.scrollOffset, this.scrollOffset + visibleBodyHeight)
				: compact && child instanceof Spacer
					? []
					: child.render(width),
		);
		return frameLines.map((line) => line + " ".repeat(Math.max(0, width - visibleWidth(line))));
	}

	handleInput(data: string): void {
		// The modal owns mouse input while open; consume only wheel packets here.
		const keyboard = data.replace(/\x1b\[<(\d+);\d+;\d+[Mm]/g, (_packet, button: string) => {
			if (button === "64") this.scrollBy(-3);
			if (button === "65") this.scrollBy(3);
			return "";
		});
		if (!keyboard) return;
		data = keyboard;
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			this.onClose();
		} else if (kb.matches(data, "tui.select.up")) {
			this.scrollBy(-1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.scrollBy(1);
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollBy(-this.getVisibleBodyHeight());
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollBy(this.getVisibleBodyHeight());
		}
	}
}
