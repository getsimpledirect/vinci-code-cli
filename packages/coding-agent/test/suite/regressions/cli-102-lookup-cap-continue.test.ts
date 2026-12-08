import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import loopbreak, {
	READ_ONLY_NAVIGATION_CEILING,
	TURN_CALL_CEILING,
} from "../../../../../vinci/extensions/vinci-loopbreak.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { runPrintMode } from "../../../src/modes/print-mode.ts";
import { createHarness, type Harness } from "../harness.ts";

const CLOSING = "The lookup-capped attempt finished.";
const NARRATION =
	"Inspecting the next batch of files in the repository to trace how navigation and continuation state are wired across turns and sessions without skipping any handler.";

function createStubTools(executed: string[]): AgentTool[] {
	return [
		{
			name: "read",
			label: "read",
			description: "Record a read call in memory",
			parameters: Type.Object({ path: Type.String() }),
			async execute(id) {
				executed.push(id);
				return { content: [{ type: "text", text: "Recorded read" }], details: {} };
			},
		},
		{
			name: "write",
			label: "write",
			description: "Record a write call in memory",
			parameters: Type.Object({ path: Type.String(), content: Type.String() }),
			async execute(id) {
				executed.push(id);
				return { content: [{ type: "text", text: "Recorded write" }], details: {} };
			},
		},
		{
			name: "bash",
			label: "bash",
			description: "Record a bash call in memory",
			parameters: Type.Object({ command: Type.String() }),
			async execute(id) {
				executed.push(id);
				return { content: [{ type: "text", text: "Recorded bash" }], details: {} };
			},
		},
	];
}

function makeReadCall(index: number, prefix: string) {
	return fauxToolCall("read", { path: `${prefix}-${index}.ts` }, { id: `${prefix}-${index}` });
}

function makeReadOnlyBashCall(index: number, prefix: string) {
	return fauxToolCall(
		"bash",
		{ command: `git diff HEAD~${index} -- ${prefix}-${index}.ts` },
		{ id: `${prefix}-${index}` },
	);
}

function makeWriteCall(index: number, prefix: string) {
	return fauxToolCall("write", { path: `${prefix}-${index}.txt`, content: "fixture" }, { id: `${prefix}-${index}` });
}

function buildLookupResponses(total: number, prefix: string, kind: "read" | "bash" = "read", batchSize = 10) {
	const responses: ReturnType<typeof fauxAssistantMessage>[] = [];
	const makeCall = kind === "read" ? makeReadCall : makeReadOnlyBashCall;
	for (let start = 1; start <= total; start += batchSize) {
		const end = Math.min(total, start + batchSize - 1);
		const calls = [];
		for (let index = start; index <= end; index++) {
			calls.push(makeCall(index, prefix));
		}
		responses.push(
			fauxAssistantMessage([{ type: "text", text: `${NARRATION} (${start}-${end})` }, ...calls], {
				stopReason: "toolUse",
			}),
		);
	}
	return responses;
}

interface BoundInteractiveMode {
	runtimeHost: unknown;
	ui: unknown;
	compactionQueuedMessages: unknown[];
	editor: { getText: () => string; setText: (text: string) => void; onAction: () => void; onEscape?: () => void };
	defaultEditor: { onEscape?: () => void };
	createExtensionUIContext: () => unknown;
	setupAutocompleteProvider: () => void;
	setupExtensionShortcuts: () => void;
	showLoadedResources: () => void;
	showStartupNoticesIfNeeded: () => void;
	updatePendingMessagesDisplay: () => void;
	showExtensionError: (path: string, event: string, error: unknown) => void;
	setupKeyHandlers: () => void;
	bindCurrentSessionExtensions: () => Promise<void>;
}

async function bindInteractive(harness: Harness, warnings: string[]): Promise<BoundInteractiveMode> {
	const mode = Object.create(InteractiveMode.prototype) as BoundInteractiveMode;
	let editorText = "";
	Object.assign(mode, {
		runtimeHost: { session: harness.session },
		ui: { requestRender() {} },
		compactionQueuedMessages: [],
		editor: {
			getText: () => editorText,
			setText: (text: string) => {
				editorText = text;
			},
			onAction() {},
		},
		createExtensionUIContext: () => ({
			notify: (message: string, level?: string) => {
				if (level === "warning") warnings.push(message);
			},
		}),
		setupAutocompleteProvider() {},
		setupExtensionShortcuts() {},
		showLoadedResources() {},
		showStartupNoticesIfNeeded() {},
		updatePendingMessagesDisplay() {},
		showExtensionError(path: string, event: string, error: unknown) {
			throw new Error(`${path} failed in ${event}: ${String(error)}`);
		},
	});
	mode.defaultEditor = mode.editor;
	mode.setupKeyHandlers();
	await mode.bindCurrentSessionExtensions();
	return mode;
}

async function withDeferredTurnstop<T>(run: (fire: () => void) => Promise<T>): Promise<T> {
	const timers: Array<() => void> = [];
	const schedule = globalThis.setTimeout;
	globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		if (ms === 200) {
			timers.push(() => callback(...args));
			return 0 as unknown as ReturnType<typeof setTimeout>;
		}
		return schedule(callback, ms, ...args);
	}) as typeof setTimeout;
	try {
		return await run(() => {
			expect(timers).toHaveLength(1);
			timers.shift()?.();
		});
	} finally {
		globalThis.setTimeout = schedule;
	}
}

describe("CLI-102: mid-stream continue after 120-lookup cap", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function runInteractiveLookupScenario(options: {
		inputs: string[];
		firstResponses: ReturnType<typeof fauxAssistantMessage>[];
		after?: ReturnType<typeof fauxAssistantMessage>[];
		onClosing?: (ctx: { harness: Harness; mode: BoundInteractiveMode }) => void | Promise<void>;
		onResuming?: (harness: Harness) => void | Promise<void>;
	}) {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_VERIFY", "1");
		const executed: string[] = [];
		const warnings: string[] = [];
		const harness = await createHarness({
			tools: createStubTools(executed),
			initialActiveToolNames: ["read", "write", "bash"],
			extensionFactories: [loopbreak],
			settings: { retry: { enabled: false }, compaction: { enabled: false }, steeringMode: "all" },
		});
		harnesses.push(harness);
		const mode = await bindInteractive(harness, warnings);
		harness.setResponses([...options.firstResponses, fauxAssistantMessage(CLOSING), ...(options.after ?? [])]);

		const timeline: string[] = [];
		let submitted = false;
		let submission: Promise<void> | undefined;
		let resumption: Promise<void> | undefined;
		let assistantTurn = 0;
		const closingAssistantIndex = options.firstResponses.length + 1;

		const unsubscribe = harness.session.agent.subscribe(async (event) => {
			if (event.type === "agent_start" || event.type === "agent_end") {
				timeline.push(event.type);
			}
			if (event.type === "message_start" && event.message.role === "assistant") {
				assistantTurn++;
			}
			if (event.type === "message_start" && event.message.role === "user") {
				const content = event.message.content;
				if (typeof content === "string") {
					timeline.push(content);
				} else {
					const part = content[0];
					if (part && part.type === "text") timeline.push(part.text);
				}
			}
			if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
			if (!submitted && assistantTurn >= closingAssistantIndex) {
				submitted = true;
				submission = (async () => {
					expect(harness.session.isStreaming).toBe(true);
					for (const input of options.inputs) {
						await harness.session.prompt(input, { streamingBehavior: "steer" });
					}
					await options.onClosing?.({ harness, mode });
				})();
				await submission;
			} else if (
				!resumption &&
				options.onResuming &&
				timeline.includes("continue") &&
				timeline.includes("agent_end")
			) {
				resumption = Promise.resolve().then(() => options.onResuming?.(harness));
				await resumption;
			}
		});

		try {
			await harness.session.prompt("Inspect the codebase.");
			expect(submitted).toBe(true);
			await submission;
			await resumption;
			const editorText = mode.editor.getText();
			return { harness, timeline, executed, warnings, editorText };
		} finally {
			unsubscribe();
		}
	}

	it("starts a fresh turn and resets the lookup budget after hitting the 120-read cap", async () => {
		const { timeline, executed } = await runInteractiveLookupScenario({
			inputs: ["continue"],
			firstResponses: buildLookupResponses(READ_ONLY_NAVIGATION_CEILING + 1, "first-read", "read"),
			after: [
				...buildLookupResponses(READ_ONLY_NAVIGATION_CEILING, "fresh-read", "read"),
				fauxAssistantMessage("Fresh lookup turn completed."),
			],
		});

		expect(executed.filter((id) => id.startsWith("first-read-"))).toHaveLength(READ_ONLY_NAVIGATION_CEILING);
		expect(timeline.slice(2)).toEqual(["agent_end", "agent_start", "continue", "agent_end"]);
		expect(executed.filter((id) => id.startsWith("fresh-read-"))).toHaveLength(READ_ONLY_NAVIGATION_CEILING);
	});

	it("starts a fresh turn and resets the lookup budget after hitting the 120 read-only shell cap", async () => {
		const { timeline, executed } = await runInteractiveLookupScenario({
			inputs: ["continue"],
			firstResponses: buildLookupResponses(READ_ONLY_NAVIGATION_CEILING + 1, "first-bash", "bash"),
			after: [
				fauxAssistantMessage(
					[fauxToolCall("bash", { command: "git diff -- resumed.ts" }, { id: "resumed-bash" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Fresh shell lookup completed."),
			],
		});

		expect(executed.filter((id) => id.startsWith("first-bash-"))).toHaveLength(READ_ONLY_NAVIGATION_CEILING);
		expect(timeline.slice(2)).toEqual(["agent_end", "agent_start", "continue", "agent_end"]);
		expect(executed.at(-1)).toBe("resumed-bash");
	});

	it("steers mid-stream continue into the same turn when under the 120-lookup cap", async () => {
		const { timeline, executed } = await runInteractiveLookupScenario({
			inputs: ["continue"],
			firstResponses: buildLookupResponses(READ_ONLY_NAVIGATION_CEILING, "uncapped-read", "read"),
			after: [
				fauxAssistantMessage([makeReadCall(121, "same-turn")], { stopReason: "toolUse" }),
				fauxAssistantMessage("Steered within same turn."),
			],
		});

		expect(executed.filter((id) => id.startsWith("uncapped-read-"))).toHaveLength(READ_ONLY_NAVIGATION_CEILING);
		expect(timeline.slice(2)).toEqual(["continue", "agent_end"]);
		expect(executed).not.toContain("same-turn-121");
	});

	it("steers non-continue instructions into the capped turn and holds only continue", async () => {
		const instruction = "Summarize the files you already read.";
		const { timeline } = await runInteractiveLookupScenario({
			inputs: [instruction, "continue"],
			firstResponses: buildLookupResponses(READ_ONLY_NAVIGATION_CEILING + 1, "mixed-read", "read"),
			after: [
				fauxAssistantMessage("Here is the summary."),
				fauxAssistantMessage("Resuming with a fresh lookup budget."),
			],
		});

		expect(timeline[2]).toBe(instruction);
		expect(timeline.slice(3)).toEqual(["agent_end", "agent_start", "continue", "agent_end"]);
	});

	it("drops queued continue on Escape or non-turnstop abort after a lookup cap", async () => {
		const instruction = "Show me the remaining files.";
		const escapeResult = await runInteractiveLookupScenario({
			inputs: ["continue", instruction],
			firstResponses: buildLookupResponses(READ_ONLY_NAVIGATION_CEILING + 1, "esc-read", "read"),
			onClosing: ({ harness, mode }) => {
				const signal = harness.session.agent.signal;
				mode.defaultEditor.onEscape?.();
				expect(signal?.aborted).toBe(true);
			},
		});

		expect(escapeResult.timeline.slice(2)).toEqual(["agent_end"]);
		expect(escapeResult.editorText).toBe(instruction);

		const extAbortResult = await runInteractiveLookupScenario({
			inputs: ["continue", instruction],
			firstResponses: buildLookupResponses(READ_ONLY_NAVIGATION_CEILING + 1, "ext-read", "read"),
			after: [fauxAssistantMessage("Unexpected continue.")],
			onClosing: ({ harness }) => {
				harness.session.extensionRunner.createContext().abort();
			},
		});

		expect(extAbortResult.timeline.slice(2)).toEqual(["agent_end"]);
		expect(extAbortResult.editorText).toBe(instruction);
	});

	it("preserves one queued continue on deferred lookup-cap turnstop and ignores stale timers", async () => {
		const after = Array.from({ length: 5 }, () => fauxAssistantMessage("Fresh turn ran."));
		const firstResponses = [
			...buildLookupResponses(READ_ONLY_NAVIGATION_CEILING, "turnstop-pre", "read"),
			fauxAssistantMessage(
				Array.from({ length: 4 }, (_, index) =>
					makeReadCall(READ_ONLY_NAVIGATION_CEILING + index + 1, "turnstop-over"),
				),
				{ stopReason: "toolUse" },
			),
		];
		const capped = await withDeferredTurnstop((fire) =>
			runInteractiveLookupScenario({
				inputs: ["continue"],
				firstResponses,
				after,
				onClosing: ({ harness }) => {
					const signal = harness.session.agent.signal;
					fire();
					expect(signal?.aborted).toBe(true);
				},
			}),
		);
		expect(capped.timeline.slice(2)).toEqual(["agent_end", "agent_start", "continue", "agent_end"]);

		let freshSignal: AbortSignal | undefined;
		const settled = await withDeferredTurnstop((fire) =>
			runInteractiveLookupScenario({
				inputs: ["continue"],
				firstResponses: [
					...buildLookupResponses(READ_ONLY_NAVIGATION_CEILING, "stale-pre", "read"),
					fauxAssistantMessage(
						Array.from({ length: 4 }, (_, index) =>
							makeReadCall(READ_ONLY_NAVIGATION_CEILING + index + 1, "stale-over"),
						),
						{ stopReason: "toolUse" },
					),
				],
				after,
				onResuming: (harness) => {
					freshSignal = harness.session.agent.signal;
					fire();
				},
			}),
		);
		expect(settled.timeline.slice(2)).toEqual(["agent_end", "agent_start", "continue", "agent_end"]);
		expect(freshSignal?.aborted).toBe(false);
	});

	it("keeps print/JSON vinciActionLimit unset on lookup cap alone and sets 25 when action cap also hits", async () => {
		vi.stubEnv("VINCI_CODE", "1");
		vi.stubEnv("VINCI_NO_VERIFY", "1");
		const executed: string[] = [];
		const harness = await createHarness({
			tools: createStubTools(executed),
			initialActiveToolNames: ["read", "write"],
			extensionFactories: [loopbreak],
			settings: { retry: { enabled: false }, compaction: { enabled: false }, steeringMode: "all" },
		});
		harnesses.push(harness);

		harness.setResponses([
			...buildLookupResponses(READ_ONLY_NAVIGATION_CEILING + 1, "print-read", "read"),
			fauxAssistantMessage(CLOSING),
		]);

		const stdout: string[] = [];
		const stderr: string[] = [];
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
			chunk: string | Uint8Array,
			cb?: () => void,
		) => {
			stdout.push(String(chunk));
			if (typeof cb === "function") cb();
			return true;
		}) as typeof process.stdout.write);
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);

		const runtime = {
			session: harness.session,
			setRebindSession() {},
			async dispose() {
				harness.session.dispose();
			},
		};

		try {
			await runPrintMode(runtime as never, { mode: "json", initialMessage: "Inspect only." });
			expect(stderr.join("")).toBe("");
			const events = stdout
				.join("")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { type?: string; vinciActionLimit?: unknown });
			const endEvent = events.find((e) => e.type === "agent_end");
			expect(endEvent).toBeDefined();
			expect(Object.hasOwn(endEvent ?? {}, "vinciActionLimit")).toBe(false);
		} finally {
			stdoutSpy.mockRestore();
			stderrSpy.mockRestore();
		}

		const bothHarness = await createHarness({
			tools: createStubTools(executed),
			initialActiveToolNames: ["read", "write"],
			extensionFactories: [loopbreak],
			settings: { retry: { enabled: false }, compaction: { enabled: false }, steeringMode: "all" },
		});
		harnesses.push(bothHarness);
		bothHarness.session.setSteeringMode("all");
		const interleaved = Array.from({ length: TURN_CALL_CEILING }, (_, index) => [
			makeWriteCall(index + 1, "both-write"),
			...Array.from({ length: 5 }, (_, offset) => makeReadCall(index * 5 + offset + 1, "both-read")).filter(
				(_call, offset) => index * 5 + offset + 1 <= READ_ONLY_NAVIGATION_CEILING + 1,
			),
		]).flat();
		interleaved.push(makeWriteCall(TURN_CALL_CEILING + 1, "both-write"));
		bothHarness.setResponses([
			fauxAssistantMessage(interleaved, { stopReason: "toolUse" }),
			fauxAssistantMessage(CLOSING),
		]);
		const observedLimits: Array<number | undefined> = [];
		bothHarness.session.subscribe((event) => {
			if (event.type === "agent_end") observedLimits.push(bothHarness.session.vinciActionLimit);
		});
		await bothHarness.session.prompt("Inspect then write.");
		expect(observedLimits).toEqual([TURN_CALL_CEILING]);
	});
});
