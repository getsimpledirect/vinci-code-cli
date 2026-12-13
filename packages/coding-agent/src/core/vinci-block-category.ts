/**
 * The one table that names why a Vinci guard paused a tool call (CLI-109 B1). Used by the interactive
 * tool row (tool-execution.ts) and the Vinci bash renderer (vinci/extensions/vinci-render.ts).
 */
export const VINCI_BLOCK_CATEGORIES: ReadonlyArray<readonly [RegExp, string]> = [
	[/paused a repeated action|stopped a repeated action|paused this identical lookup/i, "repeat detector"],
	[/reached the limit of \d+ actions/i, "action limit"],
	[/reached the limit of \d+ read-only lookups/i, "lookup limit"],
	[/paused after several failed read-only commands/i, "read-only error limit"],
	[/paused after several failed actions/i, "error limit"],
	[/reserved the remaining actions/i, "reserved actions"],
	[
		/required check .* failed|has not been rerun|kept the passing focused verification|reserved verification|direct command|unreadable and could not be re-established/i,
		"verification gate",
	],
	[/\bPlan mode\b/i, "plan mode"],
	[/stopped autonomous changes|paused further changes/i, "automation paused"],
	[/\bblocked\b|\brefuses to run\b/i, "safety guard"],
];

/** The category of a Vinci guard block reason, or undefined when no rule matches. */
export function vinciBlockCategory(text: string): string | undefined {
	for (const [pattern, category] of VINCI_BLOCK_CATEGORIES) {
		if (pattern.test(text)) return category;
	}
	return undefined;
}

/** The shown text of a guard-blocked tool call; the category tag is what the collapsed bash row reads back. */
export function vinciBlockedDisplayText(category: string | undefined): string {
	return category
		? `Vinci paused this action before it ran. (${category})`
		: "Vinci paused this action before it ran.";
}
