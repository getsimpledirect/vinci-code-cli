import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePlainChecklistSelection } from "../../../vinci/extensions/lib/ask-checklist.ts";
import registerCouncil from "../../../vinci/extensions/vinci-council.ts";
import registerCrew, { runPlainHelperViewer } from "../../../vinci/extensions/vinci-crew.ts";
import registerOrchestrate from "../../../vinci/extensions/vinci-orchestrate.ts";
import registerOutcome from "../../../vinci/extensions/vinci-outcome.ts";
import registerReview from "../../../vinci/extensions/vinci-review.ts";
import registerScope from "../../../vinci/extensions/vinci-scope.ts";
import { VinciLines } from "../src/cli/vinci-lines.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";
import { formatPlainSlashCommands, runVinciPlainMode } from "../src/modes/vinci-plain-mode.ts";
import { createHarness as createSuiteHarness, type Harness as SuiteHarness } from "./suite/harness.ts";
import { createHarnessWithExtensions, type Harness } from "./test-harness.ts";

function makeRuntime(harness: Harness): AgentSessionRuntime {
	return new AgentSessionRuntime(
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
}

describe("Vinci plain / screen-reader panels and /commands (#205)", () => {
	const cleanups: Harness[] = [];
	const suiteCleanups: SuiteHarness[] = [];

	beforeEach(() => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_SCREEN_READER", "1");
		vi.stubEnv("VINCI_PLAIN", "");
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv("PI_OFFLINE", "1");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		for (const harness of cleanups.splice(0)) {
			harness.cleanup();
		}
		for (const suite of suiteCleanups.splice(0)) {
			suite.cleanup();
		}
	});

	it("lists built-in and extension slash commands on /commands and /help, and fails closed on unhandled ui.custom", async () => {
		const harness = await createHarnessWithExtensions({
			responses: ["Unused"],
			extensionFactories: [
				{ factory: registerCouncil, path: "vinci-council.ts" },
				{ factory: registerReview, path: "vinci-review.ts" },
			],
		});
		cleanups.push(harness);
		writeFileSync(join(harness.tempDir, ".vinci-welcome-v1"), "later\n");

		const output: string[] = [];
		const inputs = ["/commands", "/help", "/quit"];
		vi.spyOn(VinciLines.prototype, "write").mockImplementation((line) => {
			output.push(line);
		});
		vi.spyOn(VinciLines.prototype, "ask").mockImplementation(async () => {
			const next = inputs.shift();
			if (next === "/commands") {
				const ui = (harness.session.extensionRunner as unknown as { uiContext?: ExtensionContext["ui"] }).uiContext;
				expect(ui).toBeDefined();
				ui!.notify("Safe \x1b]0;title\x07\x1b[31mtext\x1b[0m\x1b!", "info");
				const customResult = await ui!.custom(async () => ({ render: () => [], invalidate: () => {} }) as never);
				expect(customResult).toBeUndefined();
			}
			return next;
		});

		await runVinciPlainMode(makeRuntime(harness), { agentDir: harness.tempDir, messages: [] });

		const transcript = output.join("\n");
		expect(transcript).not.toContain("\x1b");
		expect(transcript).not.toContain("\x07");
		expect(transcript).toContain("Safe text!");
		expect(transcript).toContain("This panel is not available in plain output.");
		const commandBlocks = output.filter((line) => line.startsWith("Available slash commands:"));
		expect(commandBlocks).toHaveLength(2);
		expect(commandBlocks[0]).toContain("  /commands - List available slash commands");
		expect(commandBlocks[0]).toContain("  /council - ");
		expect(commandBlocks[0]).toContain("  /review - ");
		expect(commandBlocks[0]).toContain("  /login - ");
		expect(commandBlocks[0]).toContain("  /quit - ");
	});

	it("says why /compact failed and goes on (CLI-156)", async () => {
		const harness = await createHarnessWithExtensions({ responses: ["Unused"] });
		cleanups.push(harness);
		writeFileSync(join(harness.tempDir, ".vinci-welcome-v1"), "later\n");
		const compact = vi.spyOn(harness.session, "compact");
		const key = `sk-proj-${"Ab3dEf6hJk9mNp2qRs5t".repeat(2)}`; // Made up: no provider accepts it.
		const output: string[] = [];
		// The first one is the session's own refusal, the second stands for a refused summary.
		const inputs = ["/compact", "/compact", "/help", "/quit"];
		vi.spyOn(VinciLines.prototype, "write").mockImplementation((line) => {
			output.push(line);
		});
		vi.spyOn(VinciLines.prototype, "ask").mockImplementation(async () => {
			if (inputs.length === 3) compact.mockRejectedValueOnce(new Error(`Refused\x1b[31m summary, Bearer ${key}`));
			return inputs.shift();
		});

		await runVinciPlainMode(makeRuntime(harness), { agentDir: harness.tempDir, messages: [] });

		expect(compact).toHaveBeenCalledTimes(2);
		expect(inputs).toEqual([]);
		const errors = output.filter((line) => line.startsWith("Error - "));
		expect(errors).toHaveLength(2);
		expect(errors[0]).toBe("Error - Nothing to compact (session too small)");
		expect(errors[1]).toMatch(/^Error - Refused summary, /);
		expect(output.join("\n")).not.toContain("Ab3dEf6hJk9mNp2qRs5t");
		expect(output.some((line) => line.startsWith("Available slash commands:"))).toBe(true);
	});

	it("sanitizes control sequences, deduplicates names, and includes prompt/skill entries in formatPlainSlashCommands", () => {
		const fakeSession = {
			extensionRunner: {
				getRegisteredCommands: () => [
					{ invocationName: "help", description: "Should not overwrite built-in" },
					{ invocationName: "/custom", description: "" },
					{ invocationName: "custom", description: "\x1b[31mFilled\x1b[0m\tline\n\x1b]0;bad\x07desc\x1b" },
				],
			},
			promptTemplates: [{ name: "deploy\n\x1b[32mfast", description: "Ship \x1b[33msafely\x1b[0m\r\nnow\x1b" }],
			resourceLoader: {
				getSkills: () => ({
					skills: [{ name: "lint\x1b[35mfix\x07", description: "Check\t\x1b[36mcode\x1b[0m" }],
				}),
			},
		} as unknown as AgentSession;

		const formatted = formatPlainSlashCommands(fakeSession);
		const joined = formatted.join("\n");
		expect(joined).not.toContain("\x1b");
		expect(joined).not.toContain("\x07");
		expect(formatted).toContain("  /help - List available slash commands");
		expect(formatted.filter((line) => line.startsWith("  /custom - "))).toEqual(["  /custom - Filled line desc"]);
		expect(formatted).toContain("  /deploy fast - Ship safely now");
		expect(formatted).toContain("  /skill:lintfix - Check code");
	});

	it("parses plain multi-select checklist inputs cleanly", () => {
		expect(parsePlainChecklistSelection("1, 3", 3)).toEqual([0, 2]);
		expect(parsePlainChecklistSelection(" 2  1 2 ", 3)).toEqual([1, 0]);
		expect(parsePlainChecklistSelection("none", 3)).toEqual([]);
		expect(parsePlainChecklistSelection(" NONE ", 3)).toEqual([]);
		expect(parsePlainChecklistSelection("", 3)).toBe("cancel");
		expect(parsePlainChecklistSelection("   ", 3)).toBe("cancel");
		expect(parsePlainChecklistSelection(undefined, 3)).toBe("cancel");
		expect(parsePlainChecklistSelection(",", 3)).toBe("invalid");
		expect(parsePlainChecklistSelection(",,,", 3)).toBe("invalid");
		expect(parsePlainChecklistSelection("0", 3)).toBe("invalid");
		expect(parsePlainChecklistSelection("4", 3)).toBe("invalid");
		expect(parsePlainChecklistSelection("abc", 3)).toBe("invalid");
	});

	it("asks multi-answer ask_user checklist in plain numbered form and never treats cancelled panel as approval", async () => {
		const tools: ToolDefinition[] = [];
		const mockApi = {
			on: () => {},
			registerTool: (tool: ToolDefinition) => tools.push(tool),
			registerCommand: () => {},
		} as unknown as ExtensionAPI;
		registerScope(mockApi);
		const askUser = tools.find((tool) => tool.name === "ask_user");
		expect(askUser).toBeDefined();

		const notifications: string[] = [];
		const inputCalls: Array<{ title: string; opts?: { timeout?: number } }> = [];
		const answerQueue: Array<string | undefined> = ["1, 3", "none", "9", "2", ""];
		const customMock = vi.fn(async () => undefined);
		const inputImpl = vi.fn(async (title: string, _placeholder?: string, opts?: { timeout?: number }) => {
			inputCalls.push({ title, opts });
			return answerQueue.shift();
		});
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: "/tmp/scope-plain",
			ui: {
				notify: (msg: string) => notifications.push(msg),
				input: inputImpl,
				custom: () => {
					if (process.env.VINCI_SCREEN_READER === "1") {
						throw new Error("ui.custom must not be called under plain presentation");
					}
					return customMock();
				},
				select: async () => undefined,
				theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			},
		} as unknown as ExtensionContext;

		const params = {
			question: "Which parts should I include? \x1b]0;hi\x07\x1b[31m!\x1b[0m",
			multiple: true,
			options: [
				{ label: "\x1b[32mAuth\x1b[0m", description: "Add \x1b[33mOAuth\x1b[0m\x1b", recommended: true },
				{ label: "Billing" },
				{ label: "Audit", description: "Log actions" },
			],
		};

		const r1 = await askUser!.execute("id1", params, undefined, undefined, ctx);
		expect(r1.content[0]).toEqual({ type: "text", text: "The user chose: \x1b[32mAuth\x1b[0m, Audit" });
		expect(notifications[0]).toContain("Which parts should I include? !");
		expect(notifications[0]).toContain("  1. Auth (Recommended) - Add OAuth");
		expect(notifications[0]).toContain("  3. Audit - Log actions");
		expect(notifications[0]).not.toContain("\x1b");
		expect(notifications[0]).not.toContain("\x07");

		const r2 = await askUser!.execute("id2", params, undefined, undefined, ctx);
		expect(r2.content[0]).toEqual({
			type: "text",
			text: "The user ticked nothing — treat every option as declined.",
		});

		const r3 = await askUser!.execute("id3", params, undefined, undefined, ctx);
		expect(notifications.join("\n")).toContain("Enter displayed choice numbers separated by commas");
		expect(r3.content[0]).toEqual({ type: "text", text: "The user chose: Billing" });

		const r4 = await askUser!.execute("id4", params, undefined, undefined, ctx);
		expect((r4.content[0] as { text: string }).text).toContain("cancelled without choosing");

		// RPC mode passes timeout promptOptions and handles rejected input safely
		const rpcCtx = {
			...ctx,
			mode: "rpc",
			ui: {
				...ctx.ui,
				input: async (title: string, _placeholder?: string, opts?: { timeout?: number }) => {
					inputCalls.push({ title, opts });
					throw new Error("timed out");
				},
			},
		} as unknown as ExtensionContext;
		const rRpc = await askUser!.execute("id-rpc", params, undefined, undefined, rpcCtx);
		expect(inputCalls.at(-1)?.opts?.timeout).toBeTypeOf("number");
		expect((rRpc.content[0] as { text: string }).text).toContain("cancelled without choosing");

		// TERM=dumb with minimal ui (no ui.input) falls back cleanly to ui.custom and fails closed on cancel
		vi.stubEnv("VINCI_SCREEN_READER", "");
		vi.stubEnv("TERM", "dumb");
		const minimalCtx = {
			hasUI: true,
			mode: "tui",
			cwd: "/tmp/scope-plain",
			ui: {
				notify: (msg: string) => notifications.push(msg),
				custom: customMock,
				select: async () => undefined,
				theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			},
		} as unknown as ExtensionContext;
		const rMinimalCancel = await askUser!.execute("id-min", params, undefined, undefined, minimalCtx);
		expect(customMock).toHaveBeenCalledTimes(1);
		expect((rMinimalCancel.content[0] as { text: string }).text).toContain("cancelled without choosing");

		// Outside plain mode, cancelled ui.custom also never approves/ticks options
		vi.stubEnv("TERM", "xterm-256color");
		const rRichCancel = await askUser!.execute("id5", params, undefined, undefined, ctx);
		expect(customMock).toHaveBeenCalledTimes(2);
		expect((rRichCancel.content[0] as { text: string }).text).toContain("cancelled without choosing");
		expect(notifications.join("\n")).not.toContain("\x1b");
	});

	it("runs /council, /check, /review, /orchestrate without ui.custom in plain mode and cancels cleanly if ui.custom returns undefined", async () => {
		const suite = await createSuiteHarness();
		suiteCleanups.push(suite);
		suite.setResponses([
			// /council (4 lenses + chair)
			fauxAssistantMessage("Optimist view"),
			fauxAssistantMessage("Skeptic view"),
			fauxAssistantMessage("Realist view"),
			fauxAssistantMessage("Strategist view"),
			fauxAssistantMessage("Recommended path: \x1b[32mkeep it simple.\x1b[0m\x1b]0;bad\x07"),
			// /check
			fauxAssistantMessage("What changed: \x1b[31mupdated value.\x1b[0m\n\nTo check it worked: run tests."),
			// /review
			fauxAssistantMessage("PASS\nNo blocking \x1b[36missues\x1b[0m found."),
			// /orchestrate (decompose -> 1 work -> 1 grade -> synthesize)
			fauxAssistantMessage('["Check \x1b[33mvalue.mjs\x1b[0m"]'),
			fauxAssistantMessage("Value looks consistent."),
			fauxAssistantMessage("PASS"),
			fauxAssistantMessage("All parts \x1b[32mverified\x1b[0m cleanly."),
		]);

		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: suite.tempDir, stdio: "ignore", timeout: 5000 });
		git("init", "--quiet");
		git("config", "user.name", "Plain Panel Tester");
		git("config", "user.email", "plain@example.invalid");
		writeFileSync(join(suite.tempDir, "value.mjs"), "export const v = 1;\n");
		git("add", "--", "value.mjs");
		git("commit", "--quiet", "-m", "baseline");
		writeFileSync(join(suite.tempDir, "value.mjs"), "export const v = 2;\n");

		const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
		const mockApi = {
			on: () => {},
			registerTool: () => {},
			registerCommand: (name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
				commands.set(name, opts.handler);
			},
			getThinkingLevel: () => "off",
			setThinkingLevel: () => {},
			sendMessage: () => {},
		} as unknown as ExtensionAPI;

		registerCouncil(mockApi);
		registerOutcome(mockApi);
		registerReview(mockApi);
		registerOrchestrate(mockApi);

		const originalCwd = process.cwd();
		process.chdir(suite.tempDir);
		const notifications: string[] = [];
		const makeCtx = (allowCustom: boolean) =>
			({
				mode: "tui",
				hasUI: true,
				cwd: suite.tempDir,
				model: suite.getModel(),
				modelRegistry: suite.session.modelRegistry,
				sessionManager: suite.sessionManager,
				ui: {
					notify: (msg: string) => notifications.push(msg),
					custom: async () => {
						if (!allowCustom) throw new Error("ui.custom must not be called in plain mode");
						return undefined;
					},
				},
			}) as unknown as ExtensionContext;

		try {
			await commands.get("council")!("Should we cache?", makeCtx(false));
			await commands.get("check")!("", makeCtx(false));
			await commands.get("review")!("", makeCtx(false));
			await commands.get("orchestrate")!("Inspect \x1b[33mchange\x1b[0m", makeCtx(false));

			const plainTranscript = notifications.join("\n");
			expect(plainTranscript).not.toContain("\x1b");
			expect(plainTranscript).not.toContain("\x07");
			expect(plainTranscript).toContain("Vinci Council\n");
			expect(plainTranscript).toContain("Recommended path: keep it simple.");
			expect(plainTranscript).toContain("Did it work?\nWhat changed: updated value.");
			expect(plainTranscript).toContain("Vinci Review\nPASS");
			expect(plainTranscript).toContain("No blocking issues found.");
			expect(plainTranscript).toContain("Vinci orchestrated this\nAll parts verified cleanly.");
			expect(plainTranscript).toContain("How I broke it down:");
			expect(plainTranscript).toContain("  1. [pass] Inspect change");

			// Verify cancelled custom panel under rich mode never proceeds or approves
			vi.stubEnv("VINCI_SCREEN_READER", "");
			notifications.length = 0;
			await commands.get("council")!("Should we cache?", makeCtx(true));
			await commands.get("check")!("", makeCtx(true));
			await commands.get("review")!("", makeCtx(true));
			await commands.get("orchestrate")!("Inspect change", makeCtx(true));
			expect(notifications).toEqual([
				"Council cancelled",
				"Check cancelled",
				"Review cancelled",
				"Orchestration cancelled",
			]);
		} finally {
			process.chdir(originalCwd);
		}
	});

	it("opens /agents crew helper transcript in plain mode without calling ui.custom", async () => {
		const harness = await createHarnessWithExtensions({ responses: ["Unused"] });
		cleanups.push(harness);

		const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
		const events = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
		const mockApi = {
			on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) => {
				const list = events.get(name) ?? [];
				list.push(fn);
				events.set(name, list);
			},
			registerTool: () => {},
			registerCommand: (name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
				commands.set(name, opts.handler);
			},
			appendEntry: (customType: string, data: unknown) => {
				harness.session.sessionManager.appendCustomEntry(customType, data);
			},
		} as unknown as ExtensionAPI;

		registerCrew(mockApi);

		harness.session.sessionManager.appendCustomEntry("vinci-crew-helper", {
			id: 1,
			name: "\x1b[36mhelper-1\x1b[0m",
			task: "Inspect tests",
			status: "done",
			startedAt: Date.now() - 1000,
			finishedAt: Date.now(),
			transcript: ["\x1b[32mRan unit suite cleanly\x1b[0m"],
			summary: "Completed",
		});

		const notifications: string[] = [];
		const ctx = {
			mode: "tui",
			hasUI: true,
			cwd: harness.tempDir,
			sessionManager: harness.session.sessionManager,
			modelRegistry: harness.modelRegistry,
			ui: {
				notify: (msg: string) => notifications.push(msg),
				select: async (_title: string, options: string[]) => options[0],
				input: async () => undefined,
				setWidget: () => {},
				onTerminalInput: () => () => {},
				custom: () => {
					throw new Error("ui.custom must not be called in plain crew viewer");
				},
			},
		} as unknown as ExtensionContext;

		for (const handler of events.get("session_start") ?? []) {
			await handler({}, ctx);
		}
		await commands.get("agents")!("", ctx);

		const text = notifications.join("\n");
		expect(text).not.toContain("\x1b");
		expect(text).toContain("Agent: helper-1");
		expect(text).toContain("Task: Inspect tests");
		expect(text).toContain("  Ran unit suite cleanly");
	});

	it("supports interactive plain crew viewer actions, duplicate agent switching, and missing ui.input", async () => {
		const liveFirst = {
			id: 1,
			name: "worker",
			task: "Run tests",
			status: "working",
			streaming: true,
			client: {},
			startedAt: 1000,
			transcript: ["First line"],
		};
		const liveDuplicate = {
			id: 2,
			name: "worker",
			task: "Check build",
			status: "working",
			streaming: false,
			startedAt: 2000,
			transcript: ["Second line"],
		};
		const notifications: string[] = [];
		const selectCalls: Array<{ title: string; options: string[] }> = [];
		const selectAnswers: Array<string | undefined> = [
			"Message this agent",
			"Refresh transcript",
			"Switch agent",
			undefined, // cancel switch -> should NOT reprint transcript
			"Switch agent",
			"worker (working) (2)",
			"Close",
		];
		const inputAnswers: Array<string | undefined> = ["Focus on unit specs"];
		const sent: string[] = [];
		const ctx = {
			mode: "tui",
			hasUI: true,
			cwd: "/tmp/crew-plain",
			ui: {
				notify: (msg: string) => notifications.push(msg),
				select: async (title: string, options: string[]) => {
					selectCalls.push({ title, options });
					return selectAnswers.shift();
				},
				input: async () => inputAnswers.shift(),
			},
		} as unknown as ExtensionContext;

		await runPlainHelperViewer(
			ctx,
			liveFirst as never,
			() => [liveFirst as never, liveDuplicate as never],
			async (_helper, message) => {
				sent.push(message);
				return "Delivered to worker";
			},
		);

		expect(sent).toEqual(["Focus on unit specs"]);
		expect(selectCalls[0]?.options).toEqual(["Message this agent", "Refresh transcript", "Switch agent", "Close"]);
		expect(selectCalls[3]?.options).toEqual(["worker (working)", "worker (working) (2)"]);
		expect(notifications).toHaveLength(5);
		expect(notifications[0]).toMatch(/^Agent: worker \(working\).*\nTask: Run tests\n {2}First line$/);
		expect(notifications[1]).toBe("Delivered to worker");
		expect(notifications[2]).toMatch(/^Agent: worker \(working\).*\nTask: Run tests\n {2}First line$/);
		expect(notifications[3]).toMatch(/^Agent: worker \(working\).*\nTask: Run tests\n {2}First line$/);
		// No duplicate transcript reprint after cancelling Switch agent
		expect(notifications[4]).toMatch(/^Agent: worker \(working\).*\nTask: Check build\n {2}Second line$/);

		// Minimal harness without ctx.ui.input must omit "Message this agent" and never throw
		const noInputSelectCalls: string[][] = [];
		const noInputCtx = {
			mode: "tui",
			hasUI: true,
			cwd: "/tmp/crew-plain",
			ui: {
				notify: () => {},
				select: async (_title: string, options: string[]) => {
					noInputSelectCalls.push(options);
					return "Close";
				},
			},
		} as unknown as ExtensionContext;
		await runPlainHelperViewer(
			noInputCtx,
			liveFirst as never,
			() => [liveFirst as never],
			async () => "",
		);
		expect(noInputSelectCalls[0]).toEqual(["Refresh transcript", "Close"]);
	});
});
