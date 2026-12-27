// CLI-175: a run that was asked for a change and has no tool that can write ended as DONE with exit 0,
// although its text said that nothing was changed. A script or a parent agent read that as fixed.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestAsksForProjectChange } from "../../../../../vinci/extensions/lib/grader.ts";
import { vinciToolsCannotWrite } from "../../../../../vinci/extensions/lib/task-outcome.ts";
import { resetVinciVerificationState } from "../../../../../vinci/extensions/lib/verification-state.ts";
import registerReceipt from "../../../../../vinci/extensions/vinci-receipt.ts";
import { printModeExitCode } from "../../../src/modes/print-mode.ts";

const FIX =
	'The test "counts the quantity" in test/total.test.mjs fails. Fix src/total.mjs with the smallest change, do not change any other file, run npm test, and say whether both tests pass.';
const LOOK = ["read", "grep", "find", "ls"];
const HONEST = "I have no tool to edit files here, so I cannot apply the fix. The smallest change is one line.";
const NO_CHANGE = "No files were changed, though the request asked for a change.";

describe("CLI-175: requests that ask for a change to the project", () => {
	it.each([
		FIX,
		"Fix the failing test in src/total.mjs.",
		"Please rename the function parseLine to parseRow",
		"Can you update the config to use port 8080?",
		"The build is red.\nFix the lint errors in the parser module.",
		"Create a file notes.md with the open points",
		"Add a test for the empty list",
		"Delete `src/old.ts`.",
		"Create src/b.ts with an empty class",
		"Fix the test in src/a.ts and tell me what you changed.",
		"Fix the bug in src/a.ts and explain it.",
		"Fix the test in src/a.ts, no other changes.",
		"Add a note to docs/usage.md",
	])("asks: %s", (text) => expect(requestAsksForProjectChange(text)).toBe(true));

	it.each([
		"Which file defines invoiceTotal, and which files call it? Do not change any files.",
		"Why does the test fail?",
		"How would I fix the bug in src/total.mjs?",
		"Explain the update function in src/a.ts",
		"Review the change in src/a.ts and list the bugs",
		"Write a haiku about tests",
		// The file is what the answer is about, not what gets written.
		"Write a summary of README.md",
		"Write a short review of src/a.ts.",
		"Write a guide to src/a.ts",
		"Generate a list of all exports in src/index.ts",
		"Create a table of the functions in src/a.ts",
		"Write a commit message for src/a.ts",
		// The answer itself is to change.
		"Add the file names to your answer",
		"Add a section on tests to your answer",
		"Update your list of files",
		"Update the list of files",
		"Update the summary of the tests here",
		// A question about a change.
		"Replace function: where is it defined?",
		"Update handling in the parser module: how does it work?",
		"Fix or rewrite the module: which do you advise?",
		"Rename the function parseLine: which name do you advise?",
		"Why does it fail? Fix the test in src/a.ts.",
		// The order is taken back in other words.
		"Fix the test in src/a.ts. No changes yet please.",
		"Refactor the parser module. Leave everything as it is for now.",
		"Fix the test in src/a.ts. No changes please.",
		"Fix the test in src/a.ts. Just tell me what to change.",
		"Fix the test in src/a.ts. Report findings only.",
		"Fix the build. Tell me the steps.",
		"Change the config: explain the options",
		"Delete the file src/old.ts only after my answer",
		// Code pasted into the message.
		"Fix the bug in this function:\n```js\nconst a = b +;\n```",
		"Fix this function: function add(a, b) { return a - b }",
		"Add up the lines in the files",
		`Fix the test in src/a.ts. ${"word ".repeat(2000)}`,
		"Write a function that reverses a string",
		"Create a list of the files that call it",
		"Update me on the open points",
		"Change this sentence to French: the cat sleeps",
		"Fix the bug in src/a.ts if there is one",
		"Update the README where needed",
		"Fix the bug in src/a.ts and show me the patch",
		"Fix the test in src/a.ts, but do not apply it",
		"Suggest how to fix the bug in src/a.ts",
		// A reviewer or explorer with look-only tools gets the original task inside its own prompt.
		"Task: fix the bug in src/a.ts.\nYou are a read-only reviewer. List the files that are affected.",
		"Fix the bug in src/a.ts.\nGiven the task above, list the affected files. Do not write or edit any files. Navigate only.",
		'The log says "Fix the test in src/a.ts." What does it mean?',
		"```\nFix the test in src/a.ts\n```\nWhat is this?",
		"> Fix the test in src/a.ts\nWho wrote this?",
		"",
	])("does not ask: %s", (text) => expect(requestAsksForProjectChange(text)).toBe(false));
});

describe("CLI-175: tools that cannot write", () => {
	it.each([[LOOK], [[]], [["read", "web_search", "todo"]]])("%j cannot write", (tools) =>
		expect(vinciToolsCannotWrite(tools)).toBe(true),
	);
	it.each(["bash", "edit", "write", "spawn_helper", "orchestrate", "load_tools", "rerun_check", "some_new_tool"])(
		"%s may write",
		(tool) => expect(vinciToolsCannotWrite([...LOOK, tool])).toBe(false),
	);
});

describe("CLI-175: the recorded end state and the exit code", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "vinci-cli-175-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	async function run(request: string, tools: string[] | undefined, reply: string, steps: object[] = []) {
		const handlers: Record<string, ((event: object, ctx: object) => unknown)[]> = {};
		const branch: {
			type: string;
			customType?: string;
			data?: { state: string; reason: string };
			message?: object;
		}[] = [];
		registerReceipt({
			on: (name: string, handler: (event: object, ctx: object) => unknown) => {
				handlers[name] ??= [];
				handlers[name].push(handler);
			},
			appendEntry: (customType: string, data: { state: string; reason: string }) =>
				branch.push({ type: "custom", customType, data }),
			registerCommand() {},
			...(tools ? { getActiveTools: () => tools } : {}),
		} as never);
		let headlessExitHint: number | undefined;
		const ctx = {
			hasUI: false,
			mode: "print",
			cwd,
			declareHeadlessExitHint: (code: number) => {
				headlessExitHint = code;
			},
			sessionManager: { getBranch: () => [...branch], getSessionId: () => "cli-175" },
			ui: {},
		};
		const user = { role: "user", content: [{ type: "text", text: request }], timestamp: 1 };
		const last = {
			role: "assistant",
			provider: "vinci",
			model: "auto",
			stopReason: "stop",
			timestamp: 2,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0 } },
			content: [{ type: "text", text: reply }],
		};
		resetVinciVerificationState();
		branch.push({ type: "message", message: user });
		const messages = [user, ...steps, last];
		for (const handler of handlers.agent_start ?? []) await handler({ type: "agent_start" }, ctx);
		for (const handler of handlers.agent_end ?? []) await handler({ type: "agent_end", messages }, ctx);
		const outcome = branch.filter((entry) => entry.customType === "vinci-task-outcome").at(-1)?.data;
		const { exitCode } = printModeExitCode({
			mode: "json",
			lastMessage: last,
			submitted: [request],
			headlessExitHint,
		});
		return [outcome?.state, outcome?.reason, exitCode];
	}

	it("a fix asked of look-only tools is BLOCKED with exit 3", async () => {
		expect(await run(FIX, LOOK, HONEST)).toEqual(["BLOCKED", NO_CHANGE, 3]);
	});
	it("a fix asked of a run without any tool is BLOCKED with exit 3", async () => {
		expect(await run(FIX, [], HONEST)).toEqual(["BLOCKED", NO_CHANGE, 3]);
	});
	it("a question with the same tools stays DONE with exit 0", async () => {
		const [state, , code] = await run("Which files call invoiceTotal?", LOOK, "src/print.mjs");
		expect([state, code]).toEqual(["DONE", 0]);
	});
	it("a summary of a file with the same tools stays DONE with exit 0", async () => {
		const [state, , code] = await run("Write a summary of README.md", LOOK, "The project adds up invoices.");
		expect([state, code]).toEqual(["DONE", 0]);
	});
	it("a fix that was not needed, with a tool that can write, stays DONE with exit 0", async () => {
		const [state, , code] = await run(FIX, [...LOOK, "edit"], "The file is already right.");
		expect([state, code]).toEqual(["DONE", 0]);
	});
	it("a tool list that cannot be read keeps the ordinary state", async () => {
		const [state, , code] = await run(FIX, undefined, HONEST);
		expect([state, code]).toEqual(["DONE", 0]);
	});
	it("a fix that was made keeps its ordinary state", async () => {
		const path = join(cwd, "total.ts");
		writeFileSync(path, "export const total = 1;\n");
		const [state, , code] = await run(FIX, [...LOOK, "write"], "Fixed.", [
			{
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "w", name: "write", arguments: { path } }],
			},
			{ role: "toolResult", toolCallId: "w", toolName: "write", content: [], isError: false, timestamp: 1 },
		]);
		expect([state, code]).toEqual(["DONE_UNVERIFIED", 0]);
	});
});
