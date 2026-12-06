import "./env.mjs";
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import { VirtualTerminal } from "../../../packages/tui/test/virtual-terminal.ts";
import { createVinciUiHarness } from "./harness.mjs";

function countOccurrences(haystack, needle) {
	let count = 0;
	let index = 0;
	while ((index = haystack.indexOf(needle, index)) !== -1) {
		count++;
		index += needle.length;
	}
	return count;
}

for (const [label, envKey, envValue] of [
	["VINCI_PLAIN=1", "VINCI_PLAIN", "1"],
	["VINCI_SCREEN_READER=1", "VINCI_SCREEN_READER", "1"],
	["TERM=dumb", "TERM", "dumb"],
]) {
	test(`${label} InteractiveMode emits zero ESC bytes and does not repaint`, async () => {
		const output = [];
		const resizeWrites = [];
		const recording = new WeakSet();
		let recordingResize = false;

		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_PLAIN", "");
		vi.stubEnv("VINCI_SCREEN_READER", "");
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv(envKey, envValue);

		for (const method of [
			"start",
			"stop",
			"write",
			"moveBy",
			"hideCursor",
			"showCursor",
			"clearLine",
			"clearFromCursor",
			"clearScreen",
			"setTitle",
		]) {
			const original = VirtualTerminal.prototype[method];
			vi.spyOn(VirtualTerminal.prototype, method).mockImplementation(function (...args) {
				if (!recording.has(this)) {
					recording.add(this);
					const write = this.xterm.write.bind(this.xterm);
					vi.spyOn(this.xterm, "write").mockImplementation((data, callback) => {
						const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
						output.push(text);
						if (recordingResize) resizeWrites.push(text);
						write(data, callback);
					});
				}
				return original.apply(this, args);
			});
		}

		resetCapabilitiesCache();
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });

		let ui;
		try {
			ui = await createVinciUiHarness({ responses: ["A deterministic response."] });
			await ui.prompt("A deterministic prompt.");
			assert.equal(ui.core.faux.callCount, 1);
			recordingResize = true;
			await ui.resize(60, 20);
			recordingResize = false;
		} finally {
			if (ui) await ui.close();
			resetCapabilitiesCache();
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
		}

		const stream = output.join("");
		assert.ok(stream.length > 0, `${label}: journey must emit output`);
		assert.ok(stream.includes("A deterministic prompt."), `${label}: stream must contain prompt`);
		assert.ok(stream.includes("A deterministic response."), `${label}: stream must contain response`);
		assert.equal(
			stream.includes("\x1b"),
			false,
			`${label}: stream must contain zero ESC bytes, got: ${JSON.stringify(stream)}`,
		);
		assert.equal(stream.includes("\x07"), false, `${label}: stream must contain zero BEL bytes`);
		assert.equal(
			countOccurrences(stream, "A deterministic prompt."),
			1,
			`${label}: prompt must be written once (no keystroke or resize repaint)`,
		);
		assert.equal(
			countOccurrences(stream, "A deterministic response."),
			1,
			`${label}: response must be written once (no streaming or resize repaint)`,
		);
		assert.equal(resizeWrites.join(""), "", `${label}: resize must not repaint`);
	});
}
