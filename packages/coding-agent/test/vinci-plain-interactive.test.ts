import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setCapabilities, TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { VinciLines } from "../src/cli/vinci-lines.ts";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { BranchSummaryMessageComponent } from "../src/modes/interactive/components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { ContentOverlayComponent } from "../src/modes/interactive/components/content-overlay.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { SkillInvocationMessageComponent } from "../src/modes/interactive/components/skill-invocation-message.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { getMarkdownTheme, initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { InteractiveThemeController } from "../src/modes/interactive/theme/theme-controller.ts";
import { runVinciPlainMode } from "../src/modes/vinci-plain-mode.ts";
import { createHarnessWithExtensions, type Harness } from "./test-harness.ts";

describe("Vinci plain / screen-reader interactive components (#194)", () => {
	const cleanups: Harness[] = [];

	beforeEach(() => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_PLAIN", "1");
		vi.stubEnv("VINCI_SCREEN_READER", "");
		vi.stubEnv("TERM", "xterm-256color");
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		initTheme("dark", false);
		for (const harness of cleanups.splice(0)) {
			harness.cleanup();
		}
	});

	it("omits OSC 133 zone marks and SGR escapes on message components when plain theme is active", () => {
		(initTheme as (name?: string, watcher?: boolean, mode?: "truecolor" | "256color" | "none") => void)(
			"dark",
			false,
			"none",
		);
		expect(theme.getColorMode()).toBe("none");

		const userLines = new UserMessageComponent("Hello plain user", getMarkdownTheme(), 1).render(80);
		const assistantLines = new AssistantMessageComponent(
			{
				role: "assistant",
				content: [{ type: "text", text: "Hello plain assistant" }],
				api: "openai-responses",
				provider: "vinci",
				model: "auto",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
			false,
			getMarkdownTheme(),
		).render(80);
		const customLines = new CustomMessageComponent(
			{ role: "custom", customType: "note", content: "note body", display: true, timestamp: Date.now() },
			undefined,
			getMarkdownTheme(),
		).render(80);
		const branchLines = new BranchSummaryMessageComponent(
			{ role: "branchSummary", summary: "branch body", fromId: "1", timestamp: Date.now() },
			getMarkdownTheme(),
		).render(80);
		const compactionLines = new CompactionSummaryMessageComponent(
			{ role: "compactionSummary", summary: "compact body", tokensBefore: 100, timestamp: Date.now() },
			getMarkdownTheme(),
		).render(80);
		const skillLines = new SkillInvocationMessageComponent(
			{ name: "test-skill", location: "/tmp/SKILL.md", content: "skill body", userMessage: undefined },
			getMarkdownTheme(),
		).render(80);

		const combined = [
			...userLines,
			...assistantLines,
			...customLines,
			...branchLines,
			...compactionLines,
			...skillLines,
		].join("\n");
		expect(combined).toContain("Hello plain user");
		expect(combined).toContain("Hello plain assistant");
		expect(combined).not.toContain("\x1b");
		expect(combined).not.toContain("\x07");
		expect(combined).not.toContain("133;");
	});

	it("ContentOverlayComponent emits no mouse-tracking CSI escapes in appendOnly TUI", () => {
		initTheme("dark", false, "none");
		const terminal = new VirtualTerminal(80, 24);
		const writeSpy = vi.spyOn(terminal, "write");
		const tui = new TUI(terminal, false, { appendOnly: true });
		const overlay = new ContentOverlayComponent(tui, "Help", "Plain help body", getMarkdownTheme(), () => {});
		overlay.dispose();
		expect(writeSpy).not.toHaveBeenCalled();
	});

	it("InteractiveThemeController skips OSC 11 / DSR 996n / 2031h queries and keeps none color mode in plain mode", async () => {
		const queryBg = vi.fn(async () => ({ r: 0, g: 0, b: 0 }));
		const queryScheme = vi.fn(async () => "dark" as const);
		const setNotifications = vi.fn();
		const fakeUi = {
			invalidate: vi.fn(),
			requestRender: vi.fn(),
			onTerminalColorSchemeChange: vi.fn(() => () => {}),
			queryTerminalBackgroundColor: queryBg,
			queryTerminalColorScheme: queryScheme,
			setTerminalColorSchemeNotifications: setNotifications,
		};
		const { SettingsManager } = await import("../src/core/settings-manager.ts");
		const settings = SettingsManager.inMemory({ theme: "light/dark" });
		const controller = new (
			InteractiveThemeController as unknown as new (
				ui: unknown,
				settingsManager: unknown,
				showError: (m: string) => void,
				onChanged: () => void,
				options?: { plain?: boolean },
			) => InteractiveThemeController
		)(
			fakeUi,
			settings,
			() => {},
			() => {},
			{ plain: true },
		);

		await controller.applyFromSettings();

		expect(queryBg).not.toHaveBeenCalled();
		expect(queryScheme).not.toHaveBeenCalled();
		expect(setNotifications).not.toHaveBeenCalledWith(true);
		expect(theme.getColorMode()).toBe("none");
	});

	it("runVinciPlainMode strips control sequences from assistant replies and errors directly", async () => {
		const harness = await createHarnessWithExtensions({
			responses: ["Safe \x1b]133;A\x07\x1b[31mreply\x1b[0m\x1b]0;bad\x07"],
		});
		cleanups.push(harness);
		writeFileSync(join(harness.tempDir, ".vinci-welcome-v1"), "later\n");
		const output: string[] = [];
		const inputs = ["hi", "/quit"];
		vi.spyOn(VinciLines.prototype, "write").mockImplementation((line) => {
			output.push(line);
		});
		vi.spyOn(VinciLines.prototype, "ask").mockImplementation(async () => inputs.shift());
		const runtime = new AgentSessionRuntime(
			harness.session,
			{
				cwd: harness.tempDir,
				agentDir: harness.tempDir,
				authStorage: harness.authStorage,
				settingsManager: harness.settingsManager,
				modelRegistry: harness.modelRegistry,
				resourceLoader: harness.resourceLoader,
				diagnostics: [],
			},
			async () => {
				throw new Error("Unexpected session replacement");
			},
		);

		await runVinciPlainMode(runtime, { agentDir: harness.tempDir, messages: [] });
		const transcript = output.join("\n");
		expect(transcript).toContain("Safe reply");
		expect(transcript).not.toContain("\x1b");
		expect(transcript).not.toContain("\x07");
	});
});
