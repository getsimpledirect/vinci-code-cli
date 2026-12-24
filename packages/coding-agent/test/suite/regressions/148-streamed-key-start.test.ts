// CLI-148 F8: the start of a key is hidden while the answer is still streaming. Every key here is made up.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { vinciHideStartedKey } from "../../../src/core/vinci-stream-mask.ts";

const TAIL = "Zq7Wm2Rt9Lx4Zq7Wm2Rt9Lx4";

function message(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "vinci",
		model: "vinci-fort",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

describe("CLI-148 F8: a key that is still arriving", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it.each(["sk-proj-Zq7", "`ghp_Zq7", "AKIAZQ7W", "vinci_live_Zq7", "xoxb-Zq7"])("hides the start: %s", (start) => {
		const shown = vinciHideStartedKey(`the key is ${start}`);
		expect(shown).toContain("‹redacted›");
		expect(shown).not.toMatch(/Zq7|ZQ7/);
	});

	it.each(["finish the task-", "a desk-top", "see src/skip.ts", "sk-proj-Zq7 is the start", "‹redacted›", ""])(
		"leaves other text: %j",
		(text) => {
			expect(vinciHideStartedKey(text)).toBe(text);
		},
	);

	it("the interactive view never paints the key's characters as it grows, and shows finished text", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.resetModules();
		const { AssistantMessageComponent } = await import(
			"../../../src/modes/interactive/components/assistant-message.ts"
		);
		const { initTheme } = await import("../../../src/modes/interactive/theme/theme.ts");
		initTheme("dark");
		const component = new AssistantMessageComponent(undefined, false);
		const whole = `the key is sk-proj-${TAIL}`;
		for (let end = "the key is sk-proj-".length; end <= whole.length; end++) {
			component.updateContent(message(whole.slice(0, end)), true);
			expect(component.render(100).join("\n"), String(end)).not.toContain("Zq");
		}
		component.updateContent(message("the prefix is sk-proj-"), true);
		expect(component.render(100).join("\n")).toContain("‹redacted›");
		component.invalidate();
		expect(component.render(100).join("\n")).toContain("‹redacted›");
		component.updateContent(message("the prefix is sk-proj-"));
		expect(component.render(100).join("\n")).toContain("sk-proj-");
	});
});
