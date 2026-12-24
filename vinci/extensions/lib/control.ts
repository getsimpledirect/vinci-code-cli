/** Send model-only guidance without putting implementation instructions in the visible transcript. */
import { isAcceptedWireStatus } from "./canonical-verdicts.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { notifyVinciUiState } from "./ui-state.ts";
import {
  recordRemoteAcceptanceVerdict as recordVerificationRemoteAcceptanceVerdict,
  type RemoteVerificationResult,
} from "./verification-state.ts";
import { registerVeroAutomationStopSource } from "./vero-presentation.ts";

export type VinciAutomationStop = {
  stopped: boolean;
  reason: string;
  // Who latched the stop: "verification" (the check loop itself) or "other" (loopbreak, todo-stall…).
  // A foreign stop's reason is user-relevant — the closing BLOCKED message quotes it instead of an
  // unrelated verification summary (sweep P2-5).
  source: "verification" | "other";
};

type VinciAutomationStopStore = {
  state: VinciAutomationStop;
};

const STOP_STORE_KEY = "__vinciAutomationStopStore" as const;
type VinciGlobal = typeof globalThis & { [STOP_STORE_KEY]?: VinciAutomationStopStore };
const vinciGlobal = globalThis as VinciGlobal;
const stopStore = vinciGlobal[STOP_STORE_KEY] ?? { state: { stopped: false, reason: "", source: "other" as const } };
vinciGlobal[STOP_STORE_KEY] = stopStore;
registerVeroAutomationStopSource(() => getVinciAutomationStop().stopped);

export function getVinciAutomationStop(): Readonly<VinciAutomationStop> {
  return stopStore.state;
}

export function requestVinciAutomationStop(reason: string, source: "verification" | "other" = "other"): void {
  stopStore.state = {
    stopped: true,
    reason: reason.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim(),
    source,
  };
  notifyVinciUiState();
}

export function clearVinciAutomationStop(): void {
  stopStore.state = { stopped: false, reason: "", source: "other" };
  notifyVinciUiState();
}

// Consequential actions (a DB migration, an outward call, a system change) the guard held for the
// user's confirmation in a run with no UI to ask. The guard records each held action here when it
// blocks; the verification extension reads them so an unverifiable mutation closes as an honest handoff
// naming the held steps, instead of looping recovery into a misleading generic BLOCKED. A blocked
// tool_call never emits a tool_result, so the guard (which owns the block) is the only place that
// observes this. A LIST, not a slot: one task can gate several steps (migrate, then deploy) and the
// handoff must name them all in the order they were attempted — naming only the last one invites the
// user to run it without its prerequisites. Cleared on new user input (a new/amended task), a passing
// check, or handoff consumption.
const GATE_STORE_KEY = "__vinciConfirmationGateStore" as const;
type VinciGateGlobal = typeof globalThis & { [GATE_STORE_KEY]?: { actions: string[] } };
const gateGlobal = globalThis as VinciGateGlobal;
const gateStore = gateGlobal[GATE_STORE_KEY] ?? { actions: [] };
if (!Array.isArray(gateStore.actions)) gateStore.actions = [];
gateGlobal[GATE_STORE_KEY] = gateStore;

// CLI-113 (#361): verification reported a failing/unconfirmed check under the answer to a question and
// changed nothing. Holds the text of the request it answered ("" = none): task-outcome only trusts it
// while that is still the task's live request. Cleared on any new user input but a bare continue.
const QUESTION_KEY = Symbol.for("vinci.control.questionAnswered");

function questionStore(): { request: string } {
  const holder = globalThis as { [QUESTION_KEY]?: { request: string } };
  holder[QUESTION_KEY] ??= { request: "" };
  return holder[QUESTION_KEY];
}

export function setVinciQuestionAnswered(request: string): void {
  questionStore().request = request.trim();
}

export function getVinciQuestionAnswered(): string {
  return questionStore().request;
}

export function recordVinciConfirmationGate(action: string): void {
  const clean = action.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean && !gateStore.actions.includes(clean)) gateStore.actions.push(clean);
}

export function getVinciConfirmationGates(): readonly string[] {
  return gateStore.actions;
}

export function clearVinciConfirmationGate(): void {
  gateStore.actions.length = 0;
}

// Set by factcheck when it withholds/disclaims a current-or-version fact this turn. The completion
// receipt (loaded last) reads it so a verified CODE change doesn't append a bare "Verification passed"
// that a non-programmer reads as validating the disclaimed FACT — the two are about different subjects
// (round-2 outward-capability audit). Cleared on new user input / session start.
const FACT_DISCLAIMER_KEY = "__vinciFactDisclaimerStore" as const;
type VinciFactGlobal = typeof globalThis & { [FACT_DISCLAIMER_KEY]?: { disclaimed: boolean } };
const factGlobal = globalThis as VinciFactGlobal;
const factStore = factGlobal[FACT_DISCLAIMER_KEY] ?? { disclaimed: false };
factGlobal[FACT_DISCLAIMER_KEY] = factStore;

export function recordVinciFactDisclaimer(): void {
  factStore.disclaimed = true;
}

export function getVinciFactDisclaimer(): boolean {
  return factStore.disclaimed;
}

export function clearVinciFactDisclaimer(): void {
  factStore.disclaimed = false;
}

// The verification extension owns the only closure that can append a snapshot to the session branch
// (it needs `pi.appendEntry`). Other extensions that mutate the in-memory verification state — notably
// `/undo`, which reverts the tree and marks the prior "passed" stale — must be able to DURABLY record
// that change, or a hard kill in the window before the next event leaves the branch holding the old
// "passed" and resume re-blesses a reverted tree as verified (session-lifecycle audit P1). verification
// registers its persist closure here; undo calls it right after recordVinciMutation().
const PERSIST_STORE_KEY = "__vinciPersistVerificationStore" as const;
type VinciPersistGlobal = typeof globalThis & { [PERSIST_STORE_KEY]?: { persist: (() => void) | null } };
const persistGlobal = globalThis as VinciPersistGlobal;
const persistStore = persistGlobal[PERSIST_STORE_KEY] ?? { persist: null };
persistGlobal[PERSIST_STORE_KEY] = persistStore;

export function setVinciPersistVerification(fn: (() => void) | null): void {
  persistStore.persist = fn;
}

export function persistVinciVerificationState(): void {
  try {
    persistStore.persist?.();
  } catch {
    /* best-effort; a persist failure must never break the caller (undo, etc.) */
  }
}

// CLI-111 (#356): every message an extension injects reaches the model as a user turn, so it says it is
// automatic. While the user has declined an action in this task, it also says not to propose it again.
export const VINCI_AUTOMATIC_MARKER = "[Automatic message from Vinci, not from the user]";
// `detail` is for display (shortened); `match` is the full normalized command or path used to spot a re-proposal.
type DeclinedAction = { action: string; detail: string; match: string };
// Each extension loads its own copy of this module; the list lives on globalThis like the stop store.
const DECLINED_STORE_KEY = Symbol.for("vinci.declined-actions");
type VinciDeclinedGlobal = typeof globalThis & { [DECLINED_STORE_KEY]?: DeclinedAction[] };
const declinedGlobal = globalThis as VinciDeclinedGlobal;
if (!declinedGlobal[DECLINED_STORE_KEY]) declinedGlobal[DECLINED_STORE_KEY] = [];
const declinedActions: DeclinedAction[] = declinedGlobal[DECLINED_STORE_KEY];

// One command of a chain: everything up to an unquoted `&&`, `||`, `;` or newline.
const CHAIN_STEP = /(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|(?<!&)&(?!&)|(?<!\|)\|(?!\|)|[^;&|\n\\])/;
const CHAIN_STEPS = new RegExp(`${CHAIN_STEP.source}+`, "g");
// Steps that only prepare the next one; never what the user was asked about.
const SETUP_STEP = /^(?:(?:cd|pushd|popd|export|unset|set|source|\.|true|:)(?:\s|$)|[A-Za-z_]\w*=\S*$)/;
const DELETE_STEP = /(?:^|[\s/\\])(?:rm|rmdir|unlink|shred|trash|rimraf)(?:\s|$)|\s-delete\b|\bgit\s+(?:\S+\s+)*?(?:clean|rm)\b/i;

/**
 * CLI-148: which part of a chain the user declined. `cd sub && rm .git/index` is about the `rm`, not the
 * `cd`: `match` is that step, and `shown` keeps the preparation it needs so the command works as printed.
 * When the step cannot be told apart, both are the whole command.
 */
function declinedPart(action: string, command: string): { shown: string; match: string } {
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  const whole = flat(command);
  const grouped = /^[({]/.test(whole);
  const steps = (command.match(CHAIN_STEPS) ?? [])
    .map((step) => flat(grouped ? step.replace(/^[\s({]+|[\s)}]+$/g, "") : step))
    .filter(Boolean);
  const effects = steps.filter((step) => !SETUP_STEP.test(step));
  const step = effects.length === 1 ? effects[0] : /\b(?:delete|remove)/i.test(action) ? effects.find((s) => DELETE_STEP.test(s.replace(/'[^']*'|"[^"]*"/g, "_"))) : undefined;
  if (!step) return { shown: whole, match: whole };
  const setup = steps.slice(0, steps.indexOf(step)).filter((s) => SETUP_STEP.test(s));
  return { shown: [...setup, step].join(" && "), match: step };
}

/** The user declined an action in an approval prompt ("Skip it", "No, don't"). Kept for this task. */
export function recordVinciDeclinedAction(action: string, detail = ""): void {
  const { shown, match } = declinedPart(action, detail);
  const entry = { action: action.trim(), detail: shown.length > 60 ? `${shown.slice(0, 59)}…` : shown, match: match.toLowerCase() };
  if (!entry.action || declinedActions.some((d) => d.action === entry.action && d.match === entry.match)) return;
  declinedActions.push(entry);
  if (declinedActions.length > 5) declinedActions.shift();
}

/** A new user request (not a bare continue) starts a new task. */
export function resetVinciDeclinedActions(): void {
  declinedActions.length = 0;
}

export function vinciDeclinedActions(): readonly DeclinedAction[] {
  return declinedActions;
}

const DECLINED_VERBS: Array<[RegExp, RegExp]> = [
  [/\b(?:delete|remove)/i, /\b(?:delet\w*|remov\w*|rm)\b/i],
  [/\binstall|dependenc/i, /\b(?:install\w*|dependenc\w*)\b/i],
  [/\bconfig/i, /\bconfig\w*/i],
];

/** True when the model's text proposes again an action the user declined in this task. */
export function proposalConcernsDeclinedAction(text: string): boolean {
  const flat = text.replace(/\s+/g, " ").toLowerCase();
  return declinedActions.some(
    (d) =>
      (d.match && flat.includes(d.match)) ||
      DECLINED_VERBS.some(([inAction, inText]) => inAction.test(d.action) && inText.test(text)),
  );
}

/** One line per action the user declined in this task. */
export function vinciDeclinedNotice(): string {
  return declinedActions
    .map(
      (d) =>
        `The user declined ${d.action}${d.detail ? ` (${d.detail})` : ""} in this task. There is no other way to the same effect: do not propose it again or work around it. Tell the user plainly${d.detail ? ` they can run \`${d.detail}\` themselves` : " they can do it themselves"} if they want it.`,
    )
    .join("\n");
}

/** Content for any automatic message: the marker, the text, and the declined-action lines. */
export function vinciAutomaticMessage(content: string): string {
  const body = content.startsWith(VINCI_AUTOMATIC_MARKER) ? content.slice(VINCI_AUTOMATIC_MARKER.length).trimStart() : content;
  const declined = vinciDeclinedNotice();
  return `${VINCI_AUTOMATIC_MARKER}\n${body}${declined && !body.includes(declined) ? `\n\n${declined}` : ""}`;
}

export function sendVinciControl(pi: ExtensionAPI, customType: string, content: string): void {
  pi.sendMessage(
    {
      customType,
      display: false,
      content: vinciAutomaticMessage(content),
    },
    { triggerTurn: false, deliverAs: "steer" },
  );
}

// Record a remote verification result into the verification store. Best-effort: failures never break the caller.
type RemoteAcceptanceVerdictInput = {
  status?: string;
  summary?: string;
  snapshotDigest?: string;
  jobId?: string;
  reportUrl?: string;
  eventCursor?: string;
};

function isRemoteAcceptanceVerdictStatus(
  status: string | undefined,
): status is RemoteVerificationResult["status"] {
  return isAcceptedWireStatus(status);
}

export function recordRemoteAcceptanceVerdict(verdict: RemoteAcceptanceVerdictInput): boolean {
  try {
    if (!isRemoteAcceptanceVerdictStatus(verdict.status)) {
      console.warn("[Vinci acceptance] Remote verdict was not recorded: invalid status.");
      return false;
    }
    const recorded = recordVerificationRemoteAcceptanceVerdict({
      status: verdict.status,
      summary: verdict.summary || "",
      snapshotDigest: verdict.snapshotDigest || "",
      jobId: verdict.jobId || "",
      ...(verdict.reportUrl ? { reportUrl: verdict.reportUrl } : {}),
      ...(verdict.eventCursor ? { eventCursor: verdict.eventCursor } : {}),
    });
    if (!recorded) {
      console.warn("[Vinci acceptance] Remote verdict failed verification-state validation.");
      return false;
    }
    persistVinciVerificationState();
    return true;
  } catch (error) {
    console.warn(
      `[Vinci acceptance] Remote verdict recording failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}
