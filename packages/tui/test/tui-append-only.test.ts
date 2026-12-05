import assert from "node:assert/strict";
import { test } from "node:test";
import type { Terminal as XtermTerminal } from "@xterm/headless";
import { Editor, type EditorTheme } from "../src/components/editor.ts";
import { Input } from "../src/components/input.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { type Component, CURSOR_MARKER, TUI } from "../src/tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const plainEditorTheme: EditorTheme = {
	borderColor: (s) => s,
	selectList: {
		selectedPrefix: (s) => s,
		selectedText: (s) => s,
		description: (s) => s,
		scrollInfo: (s) => s,
		noMatch: (s) => s,
	},
};

test("appendOnly TUI emits zero ESC/BEL bytes, no cursor control, and does not repaint on resize", async () => {
	resetCapabilitiesCache();
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	const terminal = new VirtualTerminal(40, 10);
	const chunks: string[] = [];
	const xterm = Reflect.get(terminal, "xterm") as XtermTerminal;
	const origWrite = xterm.write.bind(xterm);
	xterm.write = (data, callback) => {
		chunks.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
		origWrite(data, callback);
	};

	const tui = new (
		TUI as unknown as new (
			terminal: VirtualTerminal,
			showHardwareCursor?: boolean,
			options?: { appendOnly?: boolean },
		) => TUI
	)(terminal, true, { appendOnly: true });

	const logLines: string[] = ["Booted plain session"];
	const logComponent: Component = {
		render: () => [...logLines],
		invalidate() {},
	};
	const editor = new Editor(tui, plainEditorTheme);
	editor.setText("draft");
	const input = new (Input as unknown as new (options?: { plain?: boolean }) => Input)({ plain: true });
	input.setValue("query");
	input.focused = true;

	tui.addChild(logComponent);
	tui.addChild(editor);
	tui.addChild(input);
	tui.setFocus(editor);

	try {
		tui.start();
		await terminal.waitForRender();
		const afterBootCount = chunks.length;

		const bg = await tui.queryTerminalBackgroundColor({ timeoutMs: 25 });
		assert.equal(bg, undefined);
		const scheme = await tui.queryTerminalColorScheme({ timeoutMs: 25 });
		assert.equal(scheme, undefined);
		tui.setTerminalColorSchemeNotifications(true);
		tui.terminal.setTitle("Should not emit OSC 0");
		tui.terminal.setProgress(true);
		tui.terminal.hideCursor();
		tui.terminal.showCursor();
		tui.terminal.moveBy(2);
		tui.terminal.clearLine();
		tui.terminal.clearFromCursor();
		tui.terminal.clearScreen();

		logLines.push("Second appended line");
		tui.requestRender();
		await terminal.waitForRender();
		const afterAppend = chunks.slice(afterBootCount).join("");
		assert.ok(afterAppend.includes("Second appended line"));
		assert.equal(afterAppend.includes("Booted plain session"), false, "already-written lines must not repaint");

		const beforeResizeCount = chunks.length;
		terminal.resize(32, 8);
		await terminal.waitForRender();
		assert.equal(chunks.slice(beforeResizeCount).join(""), "", "resize must not repaint in append-only mode");

		// Simultaneous resize + newly added line must emit the new line without repainting old lines.
		const beforeSimulResizeCount = chunks.length;
		logLines.push("Line added during resize");
		terminal.resize(50, 12);
		await terminal.waitForRender();
		const simulOutput = chunks.slice(beforeSimulResizeCount).join("");
		assert.ok(simulOutput.includes("Line added during resize"));
		assert.equal(simulOutput.includes("Booted plain session"), false);

		// Forced requestRender(true) must not repaint history in append-only mode.
		const beforeForceCount = chunks.length;
		tui.requestRender(true);
		await terminal.waitForRender();
		assert.equal(chunks.slice(beforeForceCount).join(""), "", "requestRender(true) must not repaint history");

		// Non-[mGKHJ] CSI, BEL, DCS, and lone ESC must be stripped by append-only applyLineResets.
		const beforeControlCount = chunks.length;
		logLines.push("Clean \x1b[1A\x1bP1$q\x1b\\\x07text\x1b");
		tui.requestRender();
		await terminal.waitForRender();
		const controlOutput = chunks.slice(beforeControlCount).join("");
		assert.ok(controlOutput.includes("Clean text"));
		assert.equal(controlOutput.includes("\x1b"), false);
		assert.equal(controlOutput.includes("\x07"), false);

		const overlay = tui.showOverlay({ render: () => ["Overlay line"], invalidate() {} }, { width: 20 });
		await terminal.waitForRender();
		overlay.hide();
		await terminal.waitForRender();

		// Direct component renders in plain mode must not emit CURSOR_MARKER or SGR 7 inverse fake cursor.
		editor.focused = true;
		const editorRendered = editor.render(40).join("\n");
		assert.equal(editorRendered.includes(CURSOR_MARKER), false, "Editor must omit CURSOR_MARKER in plain mode");
		assert.equal(editorRendered.includes("\x1b[7m"), false, "Editor must omit inverse cursor in plain mode");

		const inputRendered = input.render(40).join("\n");
		assert.equal(inputRendered.includes(CURSOR_MARKER), false, "Input must omit CURSOR_MARKER in plain mode");
		assert.equal(inputRendered.includes("\x1b[7m"), false, "Input must omit inverse cursor in plain mode");
	} finally {
		tui.stop();
		await terminal.flush();
		resetCapabilitiesCache();
	}

	const stream = chunks.join("");
	assert.ok(stream.includes("Booted plain session"));
	assert.ok(stream.includes("Second appended line"));
	assert.equal(stream.includes("\x1b"), false, `stream must contain zero ESC bytes, got: ${JSON.stringify(stream)}`);
	assert.equal(stream.includes("\x07"), false, `stream must contain zero BEL bytes, got: ${JSON.stringify(stream)}`);
});
