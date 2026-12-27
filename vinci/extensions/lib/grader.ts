/**
 * Extension-side grader wrappers for the verification system (see vinci/docs/verification.md).
 *
 * The PRIMITIVES (untracked-aware diff, skeptical grader prompt, review call, verdict parsing) now
 * live in the coding-agent CORE (`core/vinci-grader.ts`, re-exported from the package) so that ONE
 * check is shared by the core turn-end enforcement AND the extensions — "trust the check, not the
 * claim" only works if there's a single implementation. This file adds the thin, ExtensionContext-
 * flavored wrappers the tools need (task from the session branch; one-call grade for the auto-run).
 *
 * Used by `vinci-review.ts` (the review_changes tool + /review) AND `vinci-todo.ts` (auto-run on
 * "all steps done"). Additive — no core edits beyond the shared primitive file.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import {
	gatherDiff,
	type GraderCompleteOpts,
	type GraderVerdict,
	parseGraderVerdict,
	runReview,
	taskFromBranch,
	verificationEvidenceFromBranch,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { recordVinciTaskCall } from "./usage-accumulator.ts";
import { vinciVerificationDisabled } from "./verification-control.ts";
import { getVinciVerificationState } from "./verification-state.ts";

// Re-export the primitives under the names the tools already import (stable API for this layer).
export { GRADER_SYSTEM, gatherDiff, parseGraderVerdict, runReview } from "@earendil-works/pi-coding-agent";
export type CompleteOpts = GraderCompleteOpts;
export type Verdict = GraderVerdict;

type ReviewSnapshot = { root: string; head: string; digest: string; paths: number };
type ReviewBaselines = WeakMap<object, { event: object; snapshot: ReviewSnapshot | null }>;
const reviewGlobal = globalThis as typeof globalThis & { __vinciReviewRequestBaselines?: ReviewBaselines };
const requestBaselines = reviewGlobal.__vinciReviewRequestBaselines ??= new WeakMap();
const SNAPSHOT_TIMEOUT_MS = 5000;
const SNAPSHOT_MAX_BYTES = 1024 * 1024;
const SNAPSHOT_MAX_PATHS = 2000;

// Metadata only: captures staged/unstaged/untracked status without reading credentials or file
// contents. Unknown/overflow captures never establish that the request left the tree unchanged.
function reviewSnapshot(cwd: string): ReviewSnapshot | null {
	try {
		const git = (args: string[]) => {
			const result = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
				cwd, encoding: "utf8", timeout: SNAPSHOT_TIMEOUT_MS, maxBuffer: SNAPSHOT_MAX_BYTES,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
				stdio: ["ignore", "pipe", "pipe"],
			});
			if (result.error || result.status !== 0 || result.stderr.trim()) throw new Error("Git capture unavailable");
			return result.stdout;
		};
		const root = git(["rev-parse", "--show-toplevel"]).trim();
		const head = git(["rev-parse", "HEAD"]).trim();
		const records = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0");
		const signatures = [];
		for (let index = 0; index < records.length; index++) {
			const record = records[index];
			if (!record) continue;
			if (signatures.length >= SNAPSHOT_MAX_PATHS) return null;
			const status = record.slice(0, 2);
			const path = record.slice(3);
			let signature = "missing";
			try {
				const stat = lstatSync(resolve(root, path), { bigint: true });
				signature = `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			}
			signatures.push(`${record}:${signature}`);
			if (status.includes("R") || status.includes("C")) signatures.push(`source:${records[++index] ?? ""}`);
			if (signatures.length > SNAPSHOT_MAX_PATHS) return null;
		}
		return { root, head, paths: signatures.length, digest: createHash("sha256").update(JSON.stringify(signatures.sort())).digest("hex") };
	} catch {
		return null;
	}
}

export function captureReviewRequest(ctx: ExtensionContext, event: object): void {
	if (requestBaselines.get(ctx.sessionManager)?.event === event) return;
	requestBaselines.set(ctx.sessionManager, { event, snapshot: reviewSnapshot(ctx.cwd) });
}

export function gatherReviewEvidence(ctx: ExtensionContext): string {
	const baseline = requestBaselines.get(ctx.sessionManager)?.snapshot;
	const current = reviewSnapshot(ctx.cwd);
	const sameRoot = baseline && current && baseline.root === current.root;
	const scope = !sameRoot
		? "Current-request Git scope is unknown because a baseline/current capture was unavailable or the repository changed. The diff alone cannot establish when changes occurred."
		: baseline.head === current.head && baseline.digest === current.digest
			? `The Git HEAD and metadata-visible staged, unstaged and untracked state are unchanged since this request began (${baseline.paths} status records). The current diff was already present at request start; do not attribute it to this request.`
			: "Git HEAD or metadata-visible staged, unstaged or untracked state changed after this request began. Do not treat the entire working-tree diff as newly authored; inspect the change and task scope.";
	const branch = ctx.sessionManager.getBranch();
	const verification = verificationEvidenceFromBranch(branch);
	return [
		`REQUEST SCOPE EVIDENCE (captured before model work, not author prose):\n${scope}\nThis capture does not cover ignored files, transient changes, or paths outside the repository, and does not prove patch correctness.`,
		verification,
	].filter(Boolean).join("\n\n");
}

/** The most recent real user request on the branch — what the change is meant to accomplish. */
export function gatherTask(ctx: ExtensionContext): string {
	return taskFromBranch(ctx.sessionManager.getBranch() as ReadonlyArray<{ type?: string; message?: { role?: string; content?: unknown } }>);
}

// EDIT CONSENT: only a BARE continue-style prompt keeps an earlier no-edit constraint. An affirmation
// ("sure, continue") or "finish it" may be accepting an offered fix, so it is a new request here.
// Used only by currentRequestForbidsEdits.
export const CONTINUEISH_PROMPT = /^\s*(?:continue|keep going|go on|resume)[\s.!…]*$/i;

// RESUME: a whole-message continue — the nudge people type at a stalled agent — resumes the same task,
// with or without an affirmation. Loopbreak (budget carry, task capture, the action cap's continue
// pattern, post-change pacing) and the verification prompt boundary share this one meaning.
export const RESUME_PROMPT =
	/^\s*(?:(?:ok(?:ay)?|yes|yeah|yep|sure)[,\s]+)?(?:continue|keep going|go on|carry on|resume|finish(?:\s+it)?)[\s.!…]*$/i;

/** Explicit current-user constraint only; a plan, reviewer, quote or earlier request cannot set it. */
export function currentRequestForbidsEdits(ctx: ExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		const text = typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
		// A blank message (an image alone) gives no new instruction; the checkpoint reads it the same way.
		if (!text.trim() || CONTINUEISH_PROMPT.test(text)) continue;
		// CLI-145: a task that has changed a file was not a "change nothing" task by an added wording alone.
		return requestTextHoldsEdits(text, getVinciVerificationState().mutationRevision > 0);
	}
	return false;
}

/** The same test for one user message's text (e.g. before_agent_start, before it is on the branch). */
export function requestTextForbidsEdits(text: string, fileChanged = false): boolean {
	const prose = text
		.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, " ")
		.replace(/^\s*>.*$/gm, " ")
		.replace(/`[^`\n]*(?:`|$)|"(?:\\.|[^"\\])*"|(?<!\w)'(?:\\.|[^'\\])*'(?!\w)|“[^”]*”|‘[^’]*’/g, " ");
	// These explicit declarations are supported, not a general natural-language intent classifier.
	const declared =
		/(?:^|[.!?;]\s+)This is a read-only (?:verification|review|assessment) request\s*[:,.]/i.test(prose) &&
		/\b(?:do|must) not edit(?:, write, stage, commit, restore, or remove)? any project files?\b/i.test(prose);
	return declared || plainNoEditRequest(prose, fileChanged);
}

/** Line every automatic message adds while the current request forbids edits (CLI-110). */
export const NO_EDIT_STEER_LINE = "The user asked for no changes in this task; do not edit files.";

// A short list of plain no-edit wordings. A limit scoped to one thing ("do not change the API",
// "no changes to the README") does not match: the object must be files/anything/the project as a
// whole, and a following "else/to/in/outside/except …" scope or "any other …" cancels it.
const PLAIN_NO_EDIT = [
	/\b(?:do not|don['’]?t|never)\s+(?:change|edit|modify|touch)\s+(?!any\s+other\b)(?:anything|any(?: of)?(?: the| my| your)?(?: other| project)? files?|(?:the|my|project) files|files|the project|the repo(?:sitory)?)\b(?!['’]s\b|\s+(?:else|in|under|outside|except|other than|besides|apart from)\b)/i,
	/\b(?:do not|don['’]?t|never)\s+make\s+(?:any\s+)?(?:changes|edits)\b(?!\s+(?:to|in|under|outside|except|other than|besides|apart from)\b)/i,
	/(?:^\s*|[.!?;:]\s+)no (?:changes|edits)(?: please)?\s*(?:[.!;,]|$)/i,
	/\b(?:this is a|keep (?:it|this)|stay|be)\s+read-only\b|\bread-only (?:request|task|question|review|look)\b/i,
	/\bjust (?:look|looking|take a look)\b/i,
	/\b(?:only (?:explain|an explanation)|(?:I|we) only want an? (?:explanation|answer|review))\b/i,
];
// CLI-145: more ways to say it. Each of these can also be a limit on real work ("upgrade lodash without
// changing any code"), so they hold only when the rest of the message just asks, looks or explains (onlyLooks).
const NOT_TO = String.raw`(?:(?:do|must|should|may|can) not|cannot|(?:don|mustn|shouldn|can)['’]?t|never)(?: please)?`;
// CLI-145: "edit or change", "create, update or delete": a list counts when one of its verbs means any change.
const ANY_CHANGE = "(?:change|edit|modify|touch|write|update|alter)";
const LISTED_CHANGE = "(?:change|edit|modify|touch|write|update|alter|create|add|delete|remove|rename|move|fix|refactor|rewrite|commit)";
const CHANGE_LIST = String.raw`(?:${LISTED_CHANGE}(?:\s*,\s*(?:or\s+|and\s+)?|\s+(?:or|and)\s+))*${ANY_CHANGE}(?:(?:\s*,\s*(?:or\s+|and\s+)?|\s+(?:or|and)\s+)${LISTED_CHANGE})*`;
const NOT_SCOPED = String.raw`(?!['’]s\b|\s+(?:else|in|under|outside|except|other than|besides|apart from)\b)`;
// "code" also names smaller things ("the code style"), so only words that end or join a clause may follow it.
const WHOLE_CODE = String.raw`(?:any(?: of)?\s+|all\s+)?(?:(?:the|my|our|your|this|existing|source|project)\s+){0,2}code(?:base)?(?=\s*(?:$|[.,;:!?)\n–—-]|(?:and|but|or|so|just|only|yet|please|at all|for now|here|now|itself|anywhere)\b))`;
const WHOLE_PROJECT = String.raw`(?!any\s+other\b)(?:anything|any(?: of)?(?: the| my| your)?(?: other| project)? files?|(?:the|my|project) files|files|the project|the repo(?:sitory)?|${WHOLE_CODE})\b${NOT_SCOPED}`;
const NOT_SCOPED_CHANGES = String.raw`(?!\s+(?:to|in|under|outside|except|other than|besides|apart from)\b)`;
const CHANGES = String.raw`(?:any\s+)?(?:(?:code|file)\s+)?(?:changes|edits|modifications)`;
// "Don't edit." and "do not fix it" are requests only at a clause start ("these patches do not fix it" is not one).
const CLAUSE_START = String.raw`(?:^|[.!?;:,\n]|\b(?:and|but|please|just|you))\s*`;
const MORE_NO_EDIT = [
	new RegExp(String.raw`${CLAUSE_START}${NOT_TO}\s+(?:(?:edit|modify|fix)|(?:fix|repair)\s+(?:it|this|that|them|anything))(?:\s+(?:yet|now|for now))?\s*(?:[.,;:!?]|$)`, "i"),
	new RegExp(String.raw`\b(?:I|we)\s+(?:do not|don['’]?t)\s+want\s+(?:${CHANGES}\b${NOT_SCOPED_CHANGES}|you\s+to\s+${CHANGE_LIST}\s+${WHOLE_PROJECT})`, "i"),
	/\bleave\s+(?:everything|(?:all\s+)?(?:the|my|our)\s+(?:code|codebase|files|project|repo))\s+(?:alone|unchanged|untouched|as\s+(?:it\s+)?is|as\s+they\s+are)\b/i,
	new RegExp(String.raw`\b${NOT_TO}\s+${CHANGE_LIST}\s+${WHOLE_PROJECT}`, "i"),
	new RegExp(String.raw`\b${NOT_TO}\s+make\s+${CHANGES}\b${NOT_SCOPED_CHANGES}`, "i"),
	// "Make no changes": an instruction only at a clause start ("why do my edits make no changes?" is not one).
	new RegExp(String.raw`(?:^|[.!?;:,\n]|\b(?:please|and|but|then|just|(?:must|should)))\s*make\s+no\s+(?:changes|edits)\b${NOT_SCOPED_CHANGES}`, "i"),
	new RegExp(String.raw`\bwithout\s+(?:changing|editing|modifying|touching|updating|altering)\s+${WHOLE_PROJECT}`, "i"),
	new RegExp(String.raw`\bwithout\s+making\s+(?:any\s+)?(?:changes|edits)\b${NOT_SCOPED_CHANGES}`, "i"),
	/\b(?:only|just|review|explain|audit)\b[^.!?\n]*,\s*no (?:changes|edits)(?: please)?\s*(?:[.!;,]|$)/i,
	/(?:^\s*|[.!?;:]\s+)this is read-only\s*(?:[.!;:,]|$)/i,
	/(?:^\s*|[.!?;:]\s+)no (?:(?:code|file) )?(?:changes|edits)(?: please)?\s*(?:[.!;,]|$)/i,
];
// An explicit no-edit sentence holds unless the same message also gives a clear instruction to edit
// (PL msg_b697d079): an edit verb at a clause start or right after just/but/then/please/now, or
// directly after "and" ("just fix the test", "look at it and fix it"). Questions and how-to clauses never cancel it ("how would I fix it?",
// "I'll fix it myself"); when unsure, the no-edit holds and only our steers stay quiet.
const POSITIVE_EDIT =
	/(?:^|[.;:!?,\n]|\b(?:just|but|and|then|please|now))\s*(?:(?:just|but|then|please|now)\s+)*(?:fix|repair|implement|update|refactor|rewrite|patch|add|create|edit|change|modify|apply|commit|write|delete|remove|replace|insert|append|revert)\b/i;
// CLI-145: after a comma or "and", an edit verb is an instruction only when it takes an object ("and fix it");
// otherwise it is a noun in a list ("the create, update and delete handlers", "between add and remove").
const EDIT_WORD =
	"(?:fix|repair|implement|update|refactor|rewrite|patch|add|create|edit|change|modify|apply|commit|write|delete|remove|replace|insert|append|revert)";
// At a clause start these can only be instructions, so they count there and not in a list.
const OPENING_EDIT = `(?:${EDIT_WORD}|clean\\s+up|tidy|rename|move|bump|simplify|extract|convert|migrate)`;
const EDIT_INSTRUCTION = new RegExp(
	String.raw`(?:^|[.;:!?\n]|\b(?:just|only|but|then|please|now))\s*(?:(?:just|only|but|then|please|now)\s+)*${OPENING_EDIT}\b(?!\s*,\s*(?:(?:and|or)\s+)?${EDIT_WORD}\b(?!\s+(?:it|them|the|this|that|these|those|my|our|a|an|any|all|every|each)\b))|(?:,|\band)\s*${EDIT_WORD}\s+(?:it|them|this|that|these|those|the|a|an|any|all|every|each|my|our|your|its|their|both|what(?:ever)?)\b`,
	"i",
);
const QUESTION_CLAUSE =
	/\?\s*$|^\W*(?:how|what|why|which|where|when|should|would|could|can|tell me|explain|describe|suggest|show me)\b/i;

const LOOK = String.raw`(?:explain|tell|describe|show|list|find|look|review|read|check|analy[sz]e|investigate|summari[sz]e|compare|answer|audit|inspect|trace|identify|report|give|say|diagnose|understand|know|think|suggest|walk|see|search|count|measure|assess|evaluate|verify|test|reproduce|debug|discuss|explanation|review|summary|opinion|run\s+(?:the\s+|my\s+|our\s+|all\s+)?(?:\w+\s+)?(?:tests?|suite|checks?|build|linter?)\b)`;
const LOOK_START = new RegExp(String.raw`^(?:an?\s+)?${LOOK}\b`, "i");
const ASK_WORD = /^(?:why|what|how|which|where|when|who|whose|whether|if|is|are|was|were|does|do|did|has|have|had|should|may|might)\b/i;
const LEAD_WORDS =
	/^(?:[\s,.;:!?–—-]+|(?:and|but|so|or|then|just|only|please|now|yet|for now|also|first|instead|ok(?:ay)?|thanks|thank you|hi|hello|at all|here|anywhere|itself|you(?: must| should)?|(?:can|could|would|will) you|(?:I|we)(?:['’]d| would)?(?: just| only)?(?: want| need| like)(?: you)?(?: to)?|help me(?: to)?|let me)(?=[\s,.;:!?]|$))+/i;
const MORE_WORK = /(?:,|\b(?:and|but|then|so)\b)\s*(?:(?:then|just|only|please|also|now|and)\s+)*([\w-]+)(?=\s+(?:it|them|this|that|these|those|the|an?|any|all|every|each|my|our|your|its|their)\b)/gi;
const NOT_WORK = /^(?:if|whether|in|on|for|with|about|at|of|to|from|as|by|because|that|or|not|is|are|was|were|both|not|also|all)$/i;

/** One sentence that starts by asking or looking: "Review the create, update and delete handlers". */
function startsWithLook(clause: string): boolean {
	const text = clause.replace(LEAD_WORDS, "");
	return LOOK_START.test(text) || ASK_WORD.test(text);
}

/** What is left of a message once the no-edit words are taken out: nothing, questions, or asks to look or explain. */
function onlyLooks(rest: string): boolean {
	return rest.split(/(?<=[.;:!?\n])/).every((clause) => {
		const text = clause.replace(LEAD_WORDS, "").trim();
		if (!text) return true;
		if (!startsWithLook(clause) || EDIT_INSTRUCTION.test(text)) return false;
		return [...text.matchAll(MORE_WORK)].every(([, word]) => LOOK_START.test(word) || ASK_WORD.test(word) || NOT_WORK.test(word)) &&
			![...text.matchAll(/\bthen\s+([\w-]+)/gi)].some(([, word]) => !LOOK_START.test(word) && !ASK_WORD.test(word));
	});
}

/**
 * `prose` is searched for the no-edit words; `source` (quotes removed) for the work that cancels them.
 * Once a file has changed in the task, the added wordings no longer count: work can start with a look word
 * ("reproduce the bug in a new test"), and the user must not read that they asked for no changes.
 */
function holdsNoEdit(prose: string, source: string, fileChanged: boolean): boolean {
	const withoutNegated = (text: string) =>
		text.replace(/\b(?:do not|don['’]?t|never|not|no|without)\b.*?(?=\b(?:but|and|then|instead|just)\b|[.;:!?,\n]|$)/gim, " ");
	if (PLAIN_NO_EDIT.some((pattern) => pattern.test(prose))) {
		// A bare edit verb after a comma or "and" cancels, unless the sentence asks to look: then it is a noun in a list.
		return !withoutNegated(source)
			.split(/(?<=[.;:!?\n])/)
			.filter((clause) => !QUESTION_CLAUSE.test(clause))
			.some((clause) => EDIT_INSTRUCTION.test(clause) || (!startsWithLook(clause) && POSITIVE_EDIT.test(clause)));
	}
	if (fileChanged || !MORE_NO_EDIT.some((pattern) => pattern.test(prose))) return false;
	let rest = source;
	for (const pattern of MORE_NO_EDIT) rest = rest.replace(new RegExp(pattern.source, "gi"), ". ");
	return onlyLooks(withoutNegated(rest));
}

function plainNoEditRequest(prose: string, fileChanged: boolean): boolean {
	return holdsNoEdit(prose, prose.replace(/[\w-]*(?:[\\/.][\w-]+)+[\\/]?|[\w-]+[\\/]/g, " the file "), fileChanged);
}

/**
 * requestTextForbidsEdits, plus no-edit sentences it misses next to stray quote marks or a negated write (CLI-117).
 * Additive only: the second check can hold more edits, never release one the first check holds.
 *
 * Accepted limits, not chased. Missed by both checks, as before:
 * - the log says ‘don't change any files’ (straight apostrophe inside curly quotes; reads as a quote)
 * - Do not change files. The log says 'It's broken. Update failed.' (the quoted "Update" reads as an instruction)
 * - the same sentence with curly quotes
 * Held although the words are only quoted:
 * - the log says 'Error. Do not change any files.' (a quote that crosses a sentence end)
 * - a single-quoted span longer than 400 characters that contains a no-edit sentence
 */
export function requestTextHoldsEdits(text: string, fileChanged = false): boolean {
	return requestTextForbidsEdits(text, fileChanged) || missedNoEditRequest(text, fileChanged);
}

const NEGATED_OBJECT_EDIT =
	/\b(?:fix|repair|implement|update|refactor|rewrite|patch|add|create|edit|change|modify|apply|commit|write|delete|remove|replace|insert|append|revert)\s+(?:nothing|no\s+(?:files?|changes?|edits?|code|patches?))\b/gi;

// Two readings of single quotes. To find the no-edit sentence, a quoted span stays inside one sentence, so stray
// marks ('Cause, users') cannot hide it. To find an instruction that cancels it, any quoted span is left out.
function missedNoEditRequest(text: string, fileChanged: boolean): boolean {
	const unfenced = text
		.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, " ")
		.replace(/^\s*>.*$/gm, " ")
		.replace(/`[^`\n]*(?:`|$)|"(?:\\.|[^"\\])*"/g, " ")
		// A quotation after a colon that ends the message ("Explain this: '…'") is a quote, however long.
		.replace(/:\s*'(?:[^']|(?<=\w)'(?=\w))*'\s*$/, ": ");
	const prose = unfenced.replace(
		/(?<!\w)'(?:\\.|(?![.!?;]\s)[^'’\\]){0,400}'(?!\w)|“[^”]{0,400}”|‘(?:(?![.!?;]\s)[^’]){0,400}’(?!\w)/g,
		" ",
	);
	return holdsNoEdit(
		prose,
		unfenced
			.replace(/(?<!\w)'(?:\\.|[^'\\]){0,400}'(?!\w)|“[^”]{0,400}”|‘[^’]{0,400}’/g, " ")
			.replace(/(?<![\w-])[\w-]*(?:[\\/.][\w-]+)+[\\/]?|(?<![\w-])[\w-]+[\\/]/g, " the file ")
			.replace(NEGATED_OBJECT_EDIT, " no "),
		fileChanged,
	);
}

// CLI-112 (#360): a question alone never starts a repair. "Can/could/would/will you … <edit verb>" or
// "please <edit verb>" at a clause start is an edit request, as is an edit verb in a non-question clause
// (POSITIVE_EDIT). In a clause or message that opens politely ("can you…", "please…"), an edit verb after
// "and/then/," is an instruction too ("can you look into why it fails and fix it?"), and so is "… and
// can you fix it?" anywhere. A message that asks something and gives no such instruction is a question.
const EDIT_VERB =
	"(?:(?:fix|repair|implement|update|refactor|rewrite|patch|add|create|edit|change|modify|apply|commit|write|delete|remove|replace|insert|append|revert|correct)\\b|make\\s+(?:it|this|that|them|the)\\b|speed\\s+(?:\\w+\\s+)?up\\b)";
const POLITE_OPENER = /^\W*(?:please\b|(?:can|could|would|will)\s+you\b)/i;
const POLITE_EDIT = new RegExp(
	`^\\W*(?:please\\s+)?(?:(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?|please\\s+)${EDIT_VERB}`,
	"i",
);
const JOINED_EDIT = new RegExp(`(?:\\band|\\bthen|,)\\s+(?:please\\s+)?${EDIT_VERB}`, "i");
const AND_CAN_YOU_EDIT = new RegExp(`\\band\\s+(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?${EDIT_VERB}`, "i");
// CLI-113: an imperative edit verb opening a clause is an instruction even with a "?" ("Fix the test?",
// "But first delete the temp files?"), and so is "can't/won't you (just) <edit verb>".
const IMPERATIVE_EDIT = new RegExp(`^\\W*(?:(?:but|and|so|then|now|just|first|ok(?:ay)?)[\\s,]+)*${EDIT_VERB}`, "i");
const NEGATED_ASK_EDIT = new RegExp(
	`\\b(?:can['’]?t|cannot|won['’]?t|wouldn['’]?t|couldn['’]?t)\\s+you\\s+(?:(?:just|please)\\s+)*${EDIT_VERB}`,
	"i",
);
// Strict (scope) only: a clause is clearly a question when it OPENS with a question word or auxiliary.
const QUESTION_OPENER =
	/^\W*(?:why|what(?:['’]s)?|how|which|where|when|who|whose|is|are|was|were|does|do|did|has|have|had|should|would|could|can|may|might|will|isn['’]t|aren['’]t|doesn['’]t|don['’]t|didn['’]t|tell me|explain|describe|show me|suggest)\b/i;

/** True when the user's message only asks (has a question, no edit instruction). */
export function requestIsQuestionOnly(text: string): boolean {
	const clauses = text
		.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)/g, " ")
		.split(/(?<=[.;:!?\n])/)
		.filter((clause) => clause.trim());
	if (!clauses.some((clause) => QUESTION_CLAUSE.test(clause.trim()))) return false;
	const politeMessage = POLITE_OPENER.test(clauses[0] ?? "");
	return clauses.every(
		(clause) =>
			!POLITE_EDIT.test(clause) &&
			!AND_CAN_YOU_EDIT.test(clause) &&
			!IMPERATIVE_EDIT.test(clause) &&
			!NEGATED_ASK_EDIT.test(clause) &&
			!((politeMessage || POLITE_OPENER.test(clause)) && JOINED_EDIT.test(clause)) &&
			(QUESTION_CLAUSE.test(clause.trim()) || !POSITIVE_EDIT.test(clause)),
	);
}

/** CLI-113: the strict variant vinci-scope refuses edits on — every clause OPENS with a question word or
 *  auxiliary (a trailing "?" alone is not enough), and no clause that opens politely ("can you…") goes on
 *  with "and"/"then" (an unclear request is left editable). */
export function requestIsClearlyQuestionOnly(text: string): boolean {
	if (!requestIsQuestionOnly(text)) return false;
	const clauses = text
		.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)/g, " ")
		.split(/(?<=[.;:!?\n])/)
		.filter((clause) => clause.trim());
	const politeMessage = POLITE_OPENER.test(clauses[0] ?? "");
	return clauses.every(
		(clause) =>
			QUESTION_OPENER.test(clause.trim()) &&
			!((politeMessage || POLITE_OPENER.test(clause)) && /\b(?:and|then)\b/i.test(clause)),
	);
}

// CLI-145: "check out main" and "check in the config" are work, though "check" alone only looks.
const CHECK_OUT = /^check\s+(?:\w+\s+)?(?:out|in)\b/i;
const ASKS_FOR = /(?:[,\n]|\b(?:and|but|so|then|or))\s*(?:(?:can|could|would|will)\s+(?:you|we)|please)\s+/gi;

/**
 * CLI-145: true when the whole message asks, looks or explains. vinci-scope refuses a shell command that
 * changes files only then: "Could you push this branch?" has the form of a question and is a request.
 * "Can/could/would/will you (we)" and "please" count as a question only before a look or explain word.
 */
export function requestOnlyLooks(text: string): boolean {
	const prose = text
		.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)/g, " the file ")
		.replace(/[\w-]*(?:[\\/.][\w-]+)+[\\/]?/g, " the file ")
		// "Could this be a race?", "Can I delete it safely?": asked about, not asked for.
		.replace(/(^|[.;:!?,\n]\s*)(?:can|could|would|will)\s+(?!(?:you|we)\b)/gi, "$1does ")
		.replace(/\b(can|could|would|will)\s+we\b/gi, "$1 you");
	const looks = (words: string) => {
		const rest = words.replace(LEAD_WORDS, "");
		return startsWithLook(rest) && !CHECK_OUT.test(rest);
	};
	return (
		onlyLooks(prose) &&
		prose.split(/(?<=[.;:!?\n])/).every((clause) => {
			if (!clause.replace(LEAD_WORDS, "").trim()) return true;
			// After a polite opener, what "and" or "then" joins on is asked for too ("… and push?").
			const joined = POLITE_OPENER.test(clause) ? clause.split(/\b(?:and|then)\b/i).slice(1) : [];
			const asked = [...clause.matchAll(ASKS_FOR)].map((match) => clause.slice(match.index + match[0].length));
			return looks(clause) && [...joined, ...asked].every(looks);
		})
	);
}

// vinci-scope's advisory classifier (moved here in CLI-113; vinci-scope re-exports it).
const ACTION_REQUEST =
	/^\s*(?:please\s+)?(?:add|build|change|create|fix|implement|integrate|remove|rewrite|set\s*up|update|wire)\b|^\s*(?:can|could|would)\s+you\s+(?:please\s+)?(?:add|build|change|create|fix|implement|integrate|remove|rewrite|set\s*up|update|wire)\b|\b(?:go ahead|proceed|start)\b[^.!?\n]*\b(?:building|changing|creating|fixing|implementing|integrating|rewriting|updating)\b|\blet(?:['’]s| us)\s+(?:add|build|change|create|fix|implement|integrate|remove|rewrite|set\s*up|update|wire)\b|\b(?:implement|execute)\s+(?:it|this|the plan)\b|\bi want you to\s+(?:add|build|change|create|fix|implement|integrate|remove|rewrite|set\s*up|update|wire)\b|\b(?:and|then)\s+(?:fix|repair|implement|apply|correct|patch)\s+(?:it|them|the|any|every|each|what(?:ever)?)\b/i;
const ADVISORY_REQUEST =
	/\b(?:how (?:can|could|do|should|would) (?:i|we)|what if (?:i|we) (?:want|wanted) to|what would it take|give me (?:some )?(?:ideas|a plan|recommendations)|walk me through|explain how|tell me how|how would you|audit (?:this|the)|review (?:this|the)|look into (?:this|the))\b/i;
// Non-programmers ask for a deliverable by naming it ("I want a website", "build me an app",
// "I need a landing page"), not with an imperative verb. That is an action, not advice — and a
// secondary "tell me how to see it" must not flip the whole build to read-only (found live
// 2026-07-15: a "build me a website … tell me how to see it" request had every file write blocked
// as advisory, so Vinci told the non-coder to copy-paste HTML into TextEdit). A genuine advisory
// like "how do I build a website" is NOT matched — it has no "I want/need/build me …" opener.
const BUILD_REQUEST =
	/\b(?:i (?:want|need)|i'?d like|i'?ll need|build me|make me|create me|set me up with|can you (?:build|make|create|set up))\b[^.!?\n]{0,60}\b(?:web ?site|web ?app|web ?page|webpage|app|application|site|landing page|home ?page|page|form|tool|script|dashboard|spreadsheet|game|bot|cli|command[- ]line|extension|plugin|add-?on|api|program|prototype|mock-?up|demo|store|shop|blog|portfolio|newsletter|calculator|tracker|timer|widget)\b/i;

export function isAdvisoryRequest(text: string): boolean {
	return ADVISORY_REQUEST.test(text) && !ACTION_REQUEST.test(text) && !BUILD_REQUEST.test(text);
}

/** A question task for verification and character: question-only (lenient) or advisory. */
export function requestTextIsQuestion(text: string): boolean {
	return requestIsQuestionOnly(text) || isAdvisoryRequest(text);
}

/** The latest user request (a bare "continue" keeps the one before), when it is a question task. */
export function currentRequestIsQuestion(ctx: ExtensionContext): boolean {
	const request = currentRequestText(ctx);
	return request !== undefined && requestTextIsQuestion(request);
}

/** The latest user request's text, skipping bare continue-style prompts. */
export function currentRequestText(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager?.getBranch?.() ?? [];
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		const text = typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
		if (CONTINUEISH_PROMPT.test(text)) continue;
		return text;
	}
	return undefined;
}

/** One-call grade for the auto-run path: gather the real state, grade it, return text + verdict. */
export async function gradeChanges(ctx: ExtensionContext, taskOverride?: string): Promise<{ text: string; verdict: Verdict } | null> {
	if (vinciVerificationDisabled()) return null;
	if (!ctx.model) return null;
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	if (!auth.ok || !auth.apiKey) return null;
	const diff = gatherDiff(ctx.cwd);
	if (!diff) return { text: "No uncommitted changes to review.", verdict: "none" };
	const task = taskOverride?.trim() || gatherTask(ctx);
	const taskId = ctx.sessionManager.getSessionId();
	const text = await runReview(
		ctx.model,
		{
			apiKey: auth.apiKey,
			headers: auth.headers,
			env: auth.env,
			signal: ctx.signal,
			onUsage: (response) => recordVinciTaskCall(taskId, response, "grader"),
		},
		task,
		diff,
		gatherReviewEvidence(ctx),
	);
	// runReview returns "" on error/empty content — propagate as null failure signal
	if (!text) return null;
	return { text, verdict: parseGraderVerdict(text) };
}

// CLI-175: a plain order to change files of the project. Every part is narrow on purpose: see the function below.
const FILE_NAME = String.raw`(?:[\w@.-]+/)*[\w@-][\w@.-]*\.[a-z][a-z0-9]{0,5}\b`;
const ORDER_START = String.raw`^\W*(?:(?:please|now|then|and|but|just|first|also|(?:can|could|would|will)\s+you)[\s,]+)*`;
// "Fix the …", "Delete src/old.ts". Not "fix this …": that is often code pasted into the message.
const CHANGE_THING = String.raw`(?:fix|repair|refactor|patch|edit|modify|change|update|delete|remove|rename|replace|revert)\s+(?:(?:the|a|an|my|our|all|every|each|both)\b(?=.*(?:${FILE_NAME}|\b(?:bugs?|tests?|files?|code(?:base)?|functions?|methods?|class(?:es)?|modules?|configs?|dependenc(?:y|ies)|imports?|endpoints?|scripts?|components?|build|lint(?:er)?|readme|repo(?:sitory)?|project)\b))|${FILE_NAME})`;
const ADD_THING = String.raw`(?:add|insert|append)\s+(?:the|a|an)\b(?=.*(?:\b(?:to|in|into)\s+(?:the\s+)?(?:file\s+)?${FILE_NAME}|\b(?:tests?|endpoints?|dependenc(?:y|ies))\b))`;
// These verbs also mean "answer me": they count only when the file is what gets written ("Create a file notes.md
// with …"), not what the answer is about ("Write a summary of README.md").
const WRITE_FILE = String.raw`(?:write|create|implement|rewrite|generate|build)\s+(?:(?:a|an|the|new|empty|file|script|called|named)\s+)*${FILE_NAME}(?=\s*(?:$|[.,;:!]|(?:with|that|which|containing|exporting|from|and|so)\b))`;
const PROJECT_ORDER = new RegExp(`${ORDER_START}(?:${CHANGE_THING}|${ADD_THING}|${WRITE_FILE})`, "i");
const ABOUT_THE_ANSWER =
	/\b(?:your\s+(?:\w+\s+)?(?:answer|reply|response|list|table|summary|overview|review|report|message)|(?:list|table|summary|overview|report)\s+of|in (?:the|this) chat|here)\b/i;
// Any of these leaves room for a right ending without a change.
const MAY_END_UNCHANGED =
	/\b(?:read-only|if|unless|in case|(?:as|when|where) (?:needed|necessary)|suggest|propose|recommend|draft|dry[- ]run|findings only|only after|no (?:changes|edits) (?:yet|now|for now)|(?<!\band )(?:explain|tell me (?:what|how|the))|(?:show|give|print|output|return|send|reply with|answer with)\s+(?:me\s+)?(?:(?:the|a|an|your|only|just)\s+)*(?:diff|patch|fix|change|code|version|snippet)|as an?\s+(?:diff|patch)|(?:do not|don['’]?t|never|without)\s+(?:apply|sav|writ|edit(?:ing)?(?!\s+any\s+other)|modify(?:ing)?(?!\s+any\s+other)))/i;
const ORDER_AS_QUESTION = /^\W*(?:please\s+)?(?:can|could|would|will)\s+you\b/i;

/**
 * CLI-175: true only when the message plainly orders a change to files of the project. It decides that a run
 * without any tool that can write is not "done". A miss keeps the old ending; a false hit would stop a finished
 * answer. So when unsure, false: long messages, pasted code, a question, a job whose result is the answer itself.
 */
export function requestAsksForProjectChange(text: string): boolean {
	if (text.length > 8000 || /```|~~~/.test(text)) return false;
	const prose = text
		.replace(/^\s*>.*$/gm, " ")
		.replace(/"(?:\\.|[^"\\\n])*"|“[^”\n]*”|(?<!\w)'(?:\\.|[^'\\\n])*'(?!\w)/g, " ")
		.replace(/`/g, "");
	if (MAY_END_UNCHANGED.test(prose)) return false;
	if ([...PLAIN_NO_EDIT, ...MORE_NO_EDIT].some((pattern) => pattern.test(prose))) return false;
	// A dot inside a file name does not end a sentence.
	const clauses = prose.split(/(?<=[.;:!?])\s+|\n+/);
	if (clauses.some((clause) => clause.trim().endsWith("?") && !ORDER_AS_QUESTION.test(clause))) return false;
	return clauses.some((clause) => PROJECT_ORDER.test(clause) && !ABOUT_THE_ANSWER.test(clause));
}
