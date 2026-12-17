// CLI-122: the /thinking menu's Quick text must be true for every Vinci class. Quick sends
// reasoning_effort "none"; Forte cannot switch thinking off and runs at its lowest level (CLI-121),
// so the text promises the minimum the model allows, never "skips" thinking. Behaviour is unchanged.
import { describe, expect, it } from "vitest";
import { vinciClassModel } from "../../../../../vinci/extensions/vinci-provider.ts";
import vinciShell from "../../../../../vinci/extensions/vinci-shell.ts";

const QUICK = "thinks as little as the model allows — fastest answers";

type Handler = (args: string, ctx: unknown) => Promise<void>;

function thinkingCommand() {
	const commands = new Map<string, { handler: Handler }>();
	const levels: string[] = [];
	const pi = {
		registerCommand(name: string, definition: { handler: Handler }) {
			commands.set(name, definition);
		},
		async exec() {
			return { stdout: "", stderr: "", exitCode: 0 };
		},
		on() {},
		getThinkingLevel: () => "high",
		setThinkingLevel: (level: string) => levels.push(level),
	};
	vinciShell(pi as never);
	const command = commands.get("thinking");
	expect(command).toBeDefined();
	return { handler: command!.handler, levels };
}

async function pick(index: number) {
	const { handler, levels } = thinkingCommand();
	let rows: string[] = [];
	const notes: string[] = [];
	await handler("", {
		ui: {
			select: async (_title: string, options: string[]) => {
				rows = options;
				return options[index];
			},
			notify: (text: string) => notes.push(text),
		},
	});
	return { rows, notes, levels };
}

describe("CLI-122 Quick thinking text", () => {
	it("shows the three rows with the approved Quick text and no promise to skip thinking", async () => {
		const { rows } = await pick(0);
		expect(rows).toEqual([
			`Quick — ${QUICK}`,
			"Balanced — thinks first, then answers — the default   ● current",
			"Deep — maximum reasoning for hard problems (slowest)",
		]);
		expect(rows.join("\n")).not.toMatch(/skip/i);
	});

	it("picking Quick still sets the medium level and says the approved text", async () => {
		const { notes, levels } = await pick(0);
		expect(levels).toEqual(["medium"]);
		expect(notes).toEqual([`Thinking set to Quick — ${QUICK}.`]);
	});

	it("Balanced and Deep keep their levels", async () => {
		expect((await pick(1)).levels).toEqual(["high"]);
		expect((await pick(2)).levels).toEqual(["xhigh"]);
	});

	it.each(["auto", "mezzo", "forte"])("Quick on %s still sends reasoning_effort none", (id) => {
		const model = vinciClassModel(id, `Vinci ${id}`);
		expect(model.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: null,
			medium: "none",
			high: "high",
			xhigh: "xhigh",
		});
	});
});
