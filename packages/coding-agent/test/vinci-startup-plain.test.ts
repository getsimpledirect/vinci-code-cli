import { join } from "node:path";
import { ProcessTerminal } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectConfig } from "../src/cli/config-selector.ts";
import { selectSession } from "../src/cli/session-picker.ts";
import {
	isVinciPlainStartup,
	showFirstTimeSetup,
	showStartupInput,
	showStartupSelector,
} from "../src/cli/startup-ui.ts";
import { VinciLines } from "../src/cli/vinci-lines.ts";
import type { ResolvedPaths } from "../src/core/package-manager.ts";
import type { SessionInfo } from "../src/core/session-manager.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";

function setupPlainMocks(inputs: Array<string | undefined>) {
	const output: string[] = [];
	const prompts: string[] = [];
	const ask = vi.spyOn(VinciLines.prototype, "ask").mockImplementation(async (prompt) => {
		prompts.push(prompt);
		return inputs.shift();
	});
	const write = vi.spyOn(VinciLines.prototype, "write").mockImplementation((line) => {
		output.push(line);
	});
	const startTerminal = vi.spyOn(ProcessTerminal.prototype, "start").mockImplementation(() => {
		throw new Error("ProcessTerminal must not start under plain/screen-reader mode");
	});
	return { output, prompts, ask, write, startTerminal };
}

function makeSession(overrides: Partial<SessionInfo>): SessionInfo {
	const now = new Date("2026-12-04T00:00:00Z");
	return {
		path: "/tmp/session.jsonl",
		id: "session-1",
		cwd: "/tmp/project",
		created: now,
		modified: now,
		messageCount: 1,
		firstMessage: "hello",
		allMessagesText: "hello",
		...overrides,
	};
}

describe("Vinci plain / screen-reader startup screens (#204)", () => {
	beforeEach(() => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_SCREEN_READER", "1");
		vi.stubEnv("VINCI_PLAIN", "");
		vi.stubEnv("TERM", "xterm-256color");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("gates plain startup strictly on VINCI_CODE=1", () => {
		expect(isVinciPlainStartup()).toBe(true);

		vi.stubEnv("VINCI_SCREEN_READER", "");
		vi.stubEnv("VINCI_PLAIN", "1");
		expect(isVinciPlainStartup()).toBe(true);

		vi.stubEnv("VINCI_PLAIN", "");
		vi.stubEnv("TERM", "dumb");
		expect(isVinciPlainStartup()).toBe(true);

		vi.stubEnv("VINCI_CODE", "");
		vi.stubEnv("VINCI_SCREEN_READER", "1");
		vi.stubEnv("VINCI_PLAIN", "1");
		vi.stubEnv("TERM", "dumb");
		expect(isVinciPlainStartup()).toBe(false);
	});

	it.each([
		{ key: "VINCI_SCREEN_READER", value: "1", term: "xterm-256color" },
		{ key: "VINCI_PLAIN", value: "1", term: "xterm-256color" },
		{ key: "VINCI_SCREEN_READER", value: "", term: "dumb" },
	])(
		"showFirstTimeSetup writes numbered prompts once and persists theme + analytics ($key/$term)",
		async ({ key, value, term }) => {
			vi.stubEnv("VINCI_SCREEN_READER", "");
			vi.stubEnv("VINCI_PLAIN", "");
			vi.stubEnv("TERM", term);
			if (key) vi.stubEnv(key, value);

			const storage = new InMemorySettingsStorage();
			const settingsManager = SettingsManager.fromStorage(storage);
			const flushSpy = vi.spyOn(settingsManager, "flush");
			const { output, startTerminal } = setupPlainMocks(["2", "2"]);

			await showFirstTimeSetup(settingsManager);

			expect(startTerminal).not.toHaveBeenCalled();
			expect(flushSpy).toHaveBeenCalledTimes(1);
			expect(settingsManager.getTheme()).toBe("light");
			expect(settingsManager.getEnableAnalytics()).toBe(false);

			const transcript = output.join("\n");
			expect(transcript).not.toContain("\x1b");
			expect(transcript).toContain("Pick a theme.");
			expect(transcript).toContain("  1. Dark\n  2. Light");
			expect(transcript).toContain("Opt-in to anonymous usage data sharing?");
			expect(transcript).toContain("  1. Share anonymous usage data\n  2. Don't share");
		},
	);

	it("showFirstTimeSetup leaves settings untouched on cancel at step 1 or step 2", async () => {
		for (const inputs of [[""], ["1", undefined]]) {
			const storage = new InMemorySettingsStorage();
			const settingsManager = SettingsManager.fromStorage(storage);
			const initialTheme = settingsManager.getTheme();
			const initialAnalytics = settingsManager.getEnableAnalytics();
			const flushSpy = vi.spyOn(settingsManager, "flush");
			const { output, startTerminal } = setupPlainMocks([...inputs]);

			await showFirstTimeSetup(settingsManager);

			expect(startTerminal).not.toHaveBeenCalled();
			expect(flushSpy).not.toHaveBeenCalled();
			expect(settingsManager.getTheme()).toBe(initialTheme);
			expect(settingsManager.getEnableAnalytics()).toBe(initialAnalytics);
			expect(output.join("\n")).not.toContain("\x1b");
			vi.restoreAllMocks();
		}
	});

	it("showStartupSelector and showStartupInput work without TUI and handle whitespace/cancel", async () => {
		const settingsManager = SettingsManager.inMemory();
		const { output, prompts, startTerminal } = setupPlainMocks([" 2 ", "", "custom-value"]);

		const selected = await showStartupSelector(settingsManager, "Trust project?", [
			{ label: "Yes", value: true },
			{ label: "No", value: false },
		]);
		expect(selected).toBe(false);

		const cancelled = await showStartupSelector(settingsManager, "Trust project?", [
			{ label: "Yes", value: true },
			{ label: "No", value: false },
		]);
		expect(cancelled).toBeUndefined();

		const entered = await showStartupInput(settingsManager, "API key", "sk-...");
		expect(entered).toBe("custom-value");
		expect(prompts.at(-1)).toBe("API key (sk-...) ");
		expect(startTerminal).not.toHaveBeenCalled();
		expect(output.join("\n")).not.toContain("\x1b");
		expect(output.join("\n")).toContain("  1. Yes\n  2. No");
	});

	it("selectSession handles current/all loaders, strips VT escapes, and handles cancel", async () => {
		const settingsManager = SettingsManager.inMemory();
		const s1 = makeSession({ path: "/tmp/s1.jsonl", name: "\x1b[31mFix\r\nbug\t1\x1b[0m", cwd: "/repo/a" });
		const s2 = makeSession({ path: "/tmp/s2.jsonl", firstMessage: "Second task", cwd: "/repo/b" });

		const mock1 = setupPlainMocks(["1"]);
		const picked = await selectSession(
			async () => [],
			async () => [s1, s2],
			settingsManager,
		);
		expect(mock1.startTerminal).not.toHaveBeenCalled();
		expect(picked).toBe("/tmp/s1.jsonl");
		const text1 = mock1.output.join("\n");
		expect(text1).not.toContain("\x1b");
		expect(text1).toContain("  1. Fix  bug 1 (/repo/a)");
		expect(text1).toContain("  2. Second task (/repo/b)");

		vi.restoreAllMocks();
		const mock2 = setupPlainMocks([""]);
		const cancelled = await selectSession(
			async () => [s1],
			async () => [s1, s2],
			settingsManager,
		);
		expect(mock2.startTerminal).not.toHaveBeenCalled();
		expect(cancelled).toBeNull();
	});

	it("selectConfig prints scope list once, toggles user resources, switches scope, and exits cleanly", async () => {
		const agentDir = "/tmp/plain-config-agent";
		const cwd = "/tmp/plain-config-cwd";
		const storage = new InMemorySettingsStorage();
		const settingsManager = SettingsManager.fromStorage(storage);
		const flushSpy = vi.spyOn(settingsManager, "flush");

		const resolvedPaths: { global: ResolvedPaths; project: ResolvedPaths } = {
			global: {
				extensions: [
					{
						path: join(agentDir, "extensions", "user-ext.ts"),
						enabled: true,
						metadata: { source: "auto", scope: "user", origin: "top-level", baseDir: agentDir },
					},
					{
						path: join(cwd, ".pi", "extensions", "proj-ext.ts"),
						enabled: true,
						metadata: { source: "auto", scope: "project", origin: "top-level", baseDir: join(cwd, ".pi") },
					},
				],
				skills: [],
				prompts: [],
				themes: [],
			},
			project: {
				extensions: [
					{
						path: join(agentDir, "extensions", "user-ext.ts"),
						enabled: true,
						metadata: { source: "auto", scope: "user", origin: "top-level", baseDir: agentDir },
					},
					{
						path: join(cwd, ".pi", "extensions", "proj-ext.ts"),
						enabled: true,
						metadata: { source: "auto", scope: "project", origin: "top-level", baseDir: join(cwd, ".pi") },
					},
				],
				skills: [],
				prompts: [],
				themes: [],
			},
		};

		// Flow:
		// 1: invalid ("9"), 2: read-only project item ("2"), 3: toggle user-ext ("1"),
		// 4: switch to Project Local Resources ("3"), 5: cycle user-ext override ("1"), 6: Enter to close ("")
		const { output, startTerminal } = setupPlainMocks(["9", "2", "1", "3", "1", ""]);

		await selectConfig({
			resolvedPaths,
			settingsManager,
			cwd,
			agentDir,
			writeScope: "global",
			projectModeAvailable: true,
		});

		expect(startTerminal).not.toHaveBeenCalled();
		expect(flushSpy).toHaveBeenCalled();

		const transcript = output.join("\n");
		expect(transcript).not.toContain("\x1b");
		expect(output.filter((line) => line === "Global Resources")).toHaveLength(1);
		expect(output.filter((line) => line === "Project Local Resources")).toHaveLength(1);
		expect(transcript).toContain("Enter one of the displayed choice numbers.");
		expect(transcript).toContain("This item is read-only in Global Resources.");
		expect(transcript).toContain("user-ext.ts: disabled");
		expect(transcript).toContain("user-ext.ts: project unload");
		expect(settingsManager.getGlobalSettings().extensions).toContain("-extensions/user-ext.ts");
		expect(settingsManager.getProjectSettings().extensions).toContain(
			`-${join(agentDir, "extensions", "user-ext.ts")}`,
		);
	});

	it("selectConfig handles empty resource list cleanly", async () => {
		const settingsManager = SettingsManager.inMemory();
		const emptyPaths: ResolvedPaths = { extensions: [], skills: [], prompts: [], themes: [] };
		const { output, startTerminal } = setupPlainMocks([]);

		await selectConfig({
			resolvedPaths: { global: emptyPaths, project: emptyPaths },
			settingsManager,
			cwd: "/tmp/empty-cwd",
			agentDir: "/tmp/empty-agent",
			writeScope: "global",
			projectModeAvailable: false,
		});

		expect(startTerminal).not.toHaveBeenCalled();
		expect(output).toEqual(["Global Resources", "No resources found"]);
	});
});
