import { vinciMaskSecrets } from "@earendil-works/pi-coding-agent/vinci-mask";
import { vinciBlockedStatusLine } from "./blocked-status.ts";
import { getVinciQuestionAnswered } from "./control.ts";
import { formatDuration } from "./format-duration.ts";
import { getVinciHardStop } from "./hard-stop.ts";
import {
  isVinciPlanRefusal,
  isVinciRequiredOperation,
  type VinciCompoundCheck,
  vinciContinuesRequest,
  type VinciRequiredOperation,
  vinciRequiredOperations,
} from "./required-operations.ts";
export { vinciToolTextReportsFailure } from "./required-operations.ts";
import {
  addVinciAccumulatedUsage,
  getVinciTaskUsageSnapshot,
  hasVinciUsageTelemetry,
  hydrateVinciTaskUsage,
  isVinciUsageSnapshot,
  microUsdToUsd,
  subscribeVinciTaskUsage,
  summarizeVinciUsageSnapshot,
  type VinciUsageSnapshot,
  usdToMicroUsd,
  vinciResponseKey,
} from "./usage-accumulator.ts";
import {
  currentRemoteVerdict as currentVerificationRemoteVerdict,
  hasIncompleteVinciBehavioralAttempt,
  hasVinciZeroCollectionAttempt,
  vinciCheckWarrantedPath,
  getVinciLockedPassCommand,
  getVinciRequiredCheckStatus,
  vinciRequiredVerificationCommand,
  vinciVerificationCommand,
  vinciIncompleteBehavioralAttemptSummary,
  type RemoteIssuedAcceptanceVerdict,
  type VinciVerificationState,
} from "./verification-state.ts";
import { renderSecretPlaceholder } from "./secret-placeholders.ts";
import { vinciVerificationDisabled } from "./verification-control.ts";
import {
  isAcceptancePassStatus,
  isAttemptStatus,
  isVerdictStatus,
  type VerdictStatus,
} from "./canonical-verdicts.ts";
import { registerVeroTaskOutcomeSource } from "./vero-presentation.ts";
import { isVinciGatewayTimeout, vinciGatewayTimeoutText, WRAP_UP_TIMEOUT_SENTENCE } from "./vinci-gateway-timeout.ts";

export const VINCI_TASK_OUTCOME_ENTRY = "vinci-task-outcome";
export const VINCI_FALSE_COMPLETION_ENTRY = "vinci-false-completion-report";
const SCHEMA_VERSION = 1;
const GIT_CHECKPOINT_DECLINE_NOTE = "unrequested git checkpoint declined by user";

export type VinciTaskState = "DONE" | "DONE_UNVERIFIED" | "WAITING" | "BLOCKED";

/** One wording for both ask branches (#199 changed-but-unverified, #215 zero-change) so they
 *  cannot drift apart — and deliberately state-neutral about WHAT changed, since the receipt's
 *  session-delta veto may list files the turn never touched on the same record. */
/** Reachable from two adjacent arms (verification off with nothing recorded; verification on with
 *  doc-only paths). Single-sourced so a mutation cannot silently target one copy. */
const VINCI_DOC_ONLY_REASON = "Documentation change applied; no project check was required.";
/** CLI-175: a change was asked for and this run had no tool that can write. */
export const VINCI_NO_CHANGE_REASON = "No files were changed, though the request asked for a change.";
// CLI-175: tools that only look, search or ask. A tool not named here may be able to write.
const CANNOT_WRITE = new Set(["read", "grep", "find", "ls", "todo", "web_search", "web_fetch", "web_answer", "library_docs", "ask_user"]);
/** True when none of the run's tools can write. A run without any tools cannot write either. */
export function vinciToolsCannotWrite(tools: readonly string[]): boolean {
  return tools.every((tool) => CANNOT_WRITE.has(tool));
}
export const VINCI_ASK_HOLDING_REASON = "The final reply asks for your go-ahead — the work is holding for your answer.";

/**
 * D10 (wave5.md, locked decisions 4-5):
 * VERIFIED_PASS -> DONE; BLOCKED -> BLOCKED; CONDITIONAL -> DONE_UNVERIFIED.
 * FAILED/CANCELLED are not issued verdicts, so they never reach this selector or override
 * the local latch. Staled/absent records also leave the local latch authoritative.
 *
 * FAILED IS NOT A VERDICT, and used to be treated as one here. It mapped to
 * DONE_UNVERIFIED — a statement about the WORK — when what it reports is that the
 * verification JOB did not finish. A verifier that crashed says nothing about the
 * submitted snapshot: the run is no more and no less done than it already was.
 * Reading it as DONE_UNVERIFIED turns an absent assessment into a weak negative
 * one, which is the shape FR-6.4 exists to prevent — nothing may present as
 * assessed unless an assessment was issued.
 *
 * The canonical predicates own the verdict/attempt boundary. The table below
 * only translates a canonically-issued verdict into Vinci's existing receipt
 * state and default explanation.
 */
const REMOTE_VERDICT_OUTCOME_BY_STATUS = {
  VERIFIED_PASS: {
    state: "DONE",
    reason: "Remote acceptance verification passed.",
  },
  BLOCKED: {
    state: "BLOCKED",
    reason: "Remote acceptance verification found a blocker.",
  },
  CONDITIONAL: {
    state: "DONE_UNVERIFIED",
    reason: "Remote acceptance verification completed conditionally.",
  },
} as const satisfies Readonly<Record<VerdictStatus, { state: VinciTaskState; reason: string }>>;

function remoteVerdictOutcomeMapping(
  record: Readonly<{ status?: unknown; staled?: boolean }> | undefined,
): (typeof REMOTE_VERDICT_OUTCOME_BY_STATUS)[VerdictStatus] | undefined {
  if (!record || record.staled || isAttemptStatus(record.status) || !isVerdictStatus(record.status)) {
    return undefined;
  }
  return REMOTE_VERDICT_OUTCOME_BY_STATUS[record.status];
}

export function remoteVerdictTaskState(
  record: Readonly<{ status?: unknown; staled?: boolean }> | undefined,
): VinciTaskState | undefined {
  return remoteVerdictOutcomeMapping(record)?.state;
}

export type VinciTaskUsage = {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  estimatedCostUsd: number;
  /** True when any session call has missing token or cost telemetry. */
  telemetryUnavailable?: boolean;
  providers: string[];
  models: string[];
  // Same three-way split as the accumulator: `models` stays the collapsed observed-or-resolved
  // field other consumers read, while these carry the two facts separately. Kept in lockstep with
  // VinciAccumulatedUsage -- receipt-integration asserts the two rollups are deep-equal, and a
  // divergence here is a real inconsistency, not a stale expectation.
  observedModels: string[];
  resolvedModels: string[];
  observedModelCalls: number;
};

export type VinciTaskOutcome = {
  schemaVersion: typeof SCHEMA_VERSION;
  taskId: string;
  state: VinciTaskState;
  reason: string;
  wrapUpInterrupted?: "timeout";
  /** CLI-146: the 120-second limit, or any other error or stop, cut the task before its end was proven.
   *  Carried on the record so a remote pass, which speaks to a snapshot and not to the request, never
   *  displays it as done. */
  cutOff?: "timeout" | "error";
  changedFiles: string[];
  verificationStatus: VinciVerificationState["status"];
  verificationCommand: string;
  activeDurationMs?: number;
  usage: VinciTaskUsage;
  /** Supplemental complete() calls only; assistant-stream usage remains in assistantUsage. */
  supplementalUsage?: VinciUsageSnapshot;
  /** Additive client-accounting detail; future server-authoritative usage can replace this source. */
  assistantUsage?: VinciTaskUsage;
  assistantResponseKeys?: string[];
  /** [#5/#6] The machine stop that forced this record to BLOCKED, when one did. Carried on the
   *  record so a later display (the receipt, a resumed session) can never remap it back to a
   *  success state from a remote verdict — the registry itself is process-local. */
  hardStop?: { source: string; reason: string };
  /** Structured unfinished work; absent on historical outcomes, which are never reclassified. */
  requiredOperations?: VinciRequiredOperation[];
  gitCheckpointDecline?: { note: typeof GIT_CHECKPOINT_DECLINE_NOTE; count: number };
  /** Display only: the required check that failed or was not rerun, and the narrower check that
   *  passed meanwhile, when one did. Absent on historical outcomes. */
  requiredCheck?: { command: string; status: "failed" | "stale"; passed?: string };
  recordedAt: string;
};

export type VinciFalseCompletionReport = {
  schemaVersion: typeof SCHEMA_VERSION;
  reportId: string;
  taskId: string;
  outcomeRecordedAt: string;
  claimedState: "DONE" | "DONE_UNVERIFIED";
  verificationStatus: VinciVerificationState["status"];
  verificationCommand: string;
  changedFiles: string[];
  modelCalls: number;
  providers: string[];
  models: string[];
  estimatedCostUsd: number;
  note: string;
  reportedAt: string;
};

type UsageLike = {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  reasoning?: unknown;
  cost?: { total?: unknown };
};

type MessageLike = {
  role?: unknown;
  content?: unknown;
  provider?: unknown;
  model?: unknown;
  responseModel?: unknown;
  stopReason?: unknown;
  errorCode?: unknown;
  errorMessage?: unknown;
  usage?: UsageLike;
};

type ContentLike = { type?: unknown; text?: unknown };

type BuildOutcomeInput = {
  taskId: string;
  messages: readonly unknown[];
  usageMessages?: readonly unknown[];
  changedFiles: readonly string[];
  verification: Readonly<VinciVerificationState>;
  activeDurationMs?: number;
  priorOperations?: readonly VinciRequiredOperation[];
  cwd?: string;
  now?: Date;
  // Total tries, set by the session on agent_end only when the run ended on a retryable provider
  // error after its auto-retries ran out; the reason then says so plainly.
  exhaustedRetryTries?: number;
  // Set by the session on the terminal agent_end when new input cancelled a pending auto-retry.
  retryCancelled?: VinciRetryCancelled;
  // CLI-175: the request asks for a change to the project and no tool of this run can write.
  changeWasImpossible?: boolean;
};

type TaskOutcomeStore = {
  outcome?: VinciTaskOutcome;
  usageSubscriptionInstalled?: boolean;
  gitCheckpointDeclines?: Map<string, number>;
  gitCheckpointDeclinedToolCallIds?: Map<string, Set<string>>;
  shellWriteRedirectToolCallIds?: Map<string, Set<string>>;
  compoundCheckStops?: Map<string, Map<string, VinciCompoundCheck>>;
};
const STORE_KEY = "__vinciTaskOutcomeStore" as const;
const USAGE_STORE_KEY = "__vinciUsageAccumulatorStore" as const;
type UsagePersistenceStore = {
  appendEntry?: (taskId: string, customType: string, data: unknown) => boolean;
};
type VinciGlobal = typeof globalThis & {
  [STORE_KEY]?: TaskOutcomeStore;
  [USAGE_STORE_KEY]?: UsagePersistenceStore;
};
const vinciGlobal = globalThis as VinciGlobal;
const store = vinciGlobal[STORE_KEY] ?? {};
vinciGlobal[STORE_KEY] = store;
const gitCheckpointDeclines = store.gitCheckpointDeclines ??= new Map<string, number>();
const gitCheckpointDeclinedToolCallIds = store.gitCheckpointDeclinedToolCallIds ??= new Map<string, Set<string>>();
const shellWriteRedirectToolCallIds = store.shellWriteRedirectToolCallIds ??= new Map<string, Set<string>>();
const compoundCheckStops = store.compoundCheckStops ??= new Map<string, Map<string, VinciCompoundCheck>>();
registerVeroTaskOutcomeSource(() => getVinciTaskOutcome()?.state);

export function recordVinciGitCheckpointDecline(taskId: string): void {
  gitCheckpointDeclines.set(taskId, (gitCheckpointDeclines.get(taskId) ?? 0) + 1);
}

export function recordVinciGitCheckpointDeclinedToolCall(taskId: string, toolCallId: string): void {
  if (!toolCallId) return;
  const calls = gitCheckpointDeclinedToolCallIds.get(taskId) ?? new Set<string>();
  calls.add(toolCallId);
  gitCheckpointDeclinedToolCallIds.set(taskId, calls);
}

export function clearVinciGitCheckpointDeclines(taskId: string): void {
  gitCheckpointDeclines.delete(taskId);
  gitCheckpointDeclinedToolCallIds.delete(taskId);
  shellWriteRedirectToolCallIds.delete(taskId);
  compoundCheckStops.delete(taskId);
}

export function recordVinciCompoundCheckStop(taskId: string, toolCallId: string, check: VinciCompoundCheck): void {
  if (!toolCallId) return;
  const calls = compoundCheckStops.get(taskId) ?? new Map<string, VinciCompoundCheck>();
  calls.set(toolCallId, check);
  compoundCheckStops.set(taskId, calls);
}

export function recordVinciShellWriteRedirectToolCall(taskId: string, toolCallId: string): void {
  if (!toolCallId) return;
  const calls = shellWriteRedirectToolCallIds.get(taskId) ?? new Set<string>();
  calls.add(toolCallId);
  shellWriteRedirectToolCallIds.set(taskId, calls);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isTaskUsageRecord(value: unknown): boolean {
  const usage = record(value);
  if (!usage) return false;
  return (
    [
      usage.modelCalls,
      usage.inputTokens,
      usage.outputTokens,
      usage.cachedTokens,
      usage.cacheWriteTokens,
      usage.reasoningTokens,
      usage.estimatedCostUsd,
    ].every((number) => typeof number === "number" && Number.isFinite(number) && number >= 0) &&
    (usage.telemetryUnavailable === undefined || typeof usage.telemetryUnavailable === "boolean") &&
    Array.isArray(usage.providers) &&
    usage.providers.every((provider) => typeof provider === "string") &&
    Array.isArray(usage.models) &&
    usage.models.every((model) => typeof model === "string")
  );
}

function assistantMessages(messages: readonly unknown[]): MessageLike[] {
  return messages
    .map((message) => record(message) as MessageLike | undefined)
    .filter((message): message is MessageLike => message?.role === "assistant");
}

/** Successful structured writes can target files omitted from the project change list. */
function attemptedFileChange(messages: readonly unknown[]): boolean {
  return assistantMessages(messages).some((message) => Array.isArray(message.content) && message.content.some((part) => {
    const content = record(part);
    return content?.type === "toolCall" && (content.name === "edit" || content.name === "write");
  }));
}

function assistantText(message: MessageLike | undefined): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .map((part) => record(part) as ContentLike | undefined)
    .filter((part): part is ContentLike => part?.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text))
    .join("\n");
}

function userFacingFailure(error: string): string {
  if (/Provider stream timed out after \d+ms without (?:an|a content) event/i.test(error)) {
    return "Vinci's provider stopped responding after repeated attempts. Continue to retry from where it paused.";
  }
  return error;
}

function summarizeAssistantUsage(messages: readonly unknown[]): VinciTaskUsage {
  const providers = new Set<string>();
  const models = new Set<string>();
  const observedModels = new Set<string>();
  const resolvedModels = new Set<string>();
  let observedModelCalls = 0;
  // Assistant-stream and supplemental costs both accumulate as integer micro-USD internally.
  let estimatedCostMicroUsd = 0;
  const usage: VinciTaskUsage = {
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimatedCostUsd: 0,
    providers: [],
    models: [],
    observedModels: [],
    resolvedModels: [],
    observedModelCalls: 0,
  };
  for (const message of assistantMessages(messages)) {
    usage.modelCalls++;
    if (!hasVinciUsageTelemetry(message.usage, message.content)) usage.telemetryUnavailable = true;
    usage.inputTokens += finite(message.usage?.input);
    usage.outputTokens += finite(message.usage?.output);
    usage.cachedTokens += finite(message.usage?.cacheRead);
    usage.cacheWriteTokens += finite(message.usage?.cacheWrite);
    usage.reasoningTokens += finite(message.usage?.reasoning);
    estimatedCostMicroUsd += usdToMicroUsd(finite(message.usage?.cost?.total));
    if (typeof message.provider === "string" && message.provider) providers.add(message.provider);
    // Machine-observed served id: only ever what the provider reported on the wire.
    const observed =
      typeof message.responseModel === "string" && message.responseModel ? message.responseModel : "";
    // Resolver's choice: recorded unconditionally, and never used to stand in for `observed`.
    const resolved = typeof message.model === "string" && message.model ? message.model : "";
    if (observed) {
      observedModels.add(observed);
      observedModelCalls += 1;
    }
    if (resolved) resolvedModels.add(resolved);
    const model = observed || resolved;
    if (model) models.add(model);
  }
  usage.estimatedCostUsd = microUsdToUsd(estimatedCostMicroUsd);
  usage.providers = [...providers].sort();
  usage.models = [...models].sort();
  usage.observedModels = [...observedModels].sort();
  usage.resolvedModels = [...resolvedModels].sort();
  usage.observedModelCalls = observedModelCalls;
  return usage;
}

function assistantResponseKeys(messages: readonly unknown[]): Set<string> {
  const keys = new Set<string>();
  for (const message of assistantMessages(messages)) {
    const key = vinciResponseKey(message);
    if (key) keys.add(key);
  }
  return keys;
}

function combinedTaskUsage(
  assistantUsage: Readonly<VinciTaskUsage>,
  supplementalUsage: Readonly<VinciUsageSnapshot>,
): VinciTaskUsage {
  return addVinciAccumulatedUsage(
    {
      ...assistantUsage,
      providers: assistantUsage.providers.slice(),
      models: assistantUsage.models.slice(),
    },
    summarizeVinciUsageSnapshot(supplementalUsage),
  );
}

export function summarizeVinciTaskUsage(
  messages: readonly unknown[],
  taskId?: string,
): VinciTaskUsage {
  const streamUsage = summarizeAssistantUsage(messages);
  if (!taskId) return streamUsage;
  return combinedTaskUsage(streamUsage, getVinciTaskUsageSnapshot(taskId, assistantResponseKeys(messages)));
}

export function currentRemoteVerdict(
  verification: Readonly<VinciVerificationState>,
): RemoteIssuedAcceptanceVerdict | undefined {
  return vinciVerificationDisabled() ? undefined : currentVerificationRemoteVerdict(verification);
}

function remoteVerdictOutcome(record: RemoteIssuedAcceptanceVerdict): { state: VinciTaskState; reason: string } {
  const mapped = remoteVerdictOutcomeMapping(record);
  if (!mapped) throw new Error("A non-current remote verdict cannot determine task state.");
  return {
    state: mapped.state,
    reason: record.summary || mapped.reason,
  };
}

/**
 * What this run looks like from LOCAL evidence only — the checks that actually ran here, with any
 * remote acceptance verdict ignored.
 *
 * This exists because the two audiences differ (#171). The receipt shows a human the remote
 * verdict, which is the more informative answer. The headless exit code answers a script, and a
 * script must never be told "success" by a remote service when the check that ran on this machine
 * failed — that is #22's laundering shape and it would break #127's exit contract.
 */
/**
 * Does the CLOSING of a final message ask the user for a decision the run is holding on? A narrow
 * POSITIVE grammar (#43's lesson: reject-lists are never complete, so this is an allowlist of
 * approval-to-proceed phrasings), matched against the tail only — a mid-message aside must not
 * reclassify a finished answer. False negatives are safe (the outcome keeps today's state);
 * false positives would flip headless exits, so no generic question detection ("?" alone) here.
 */
export function vinciFinalMessageAsksUser(text: string): boolean {
  // 400 chars: Vinci's own appended hedges ("run it yourself to confirm…", ~165 chars) sit inside
  // this tail, and the model's actual closing must still fit in front of them.
  const closing = text.trim().slice(-400);
  // Review-probed exclusions: no bare "say go" (matched "the checks say go" — a completion
  // statement), and "waiting for your" is noun-bounded ("waiting for your infra team" is a
  // third-party dependency, not an ask). Negated or quoted phrasings can still match; that
  // residual is bounded to otherwise-unverified outcomes and accepted.
  return /\b(?:just confirm\b|confirm(?:,)? and i(?:'|’)ll\b|your (?:go-ahead|confirmation|approval|permission)\b|waiting (?:on|for) your (?:go-ahead|confirmation|approval|permission|answer|decision|word)\b|(?:shall|should|may) i (?:apply|proceed|continue|go ahead|commit|push|merge|deploy)\b|want me to (?:apply|proceed|continue|go ahead|commit|push|merge|deploy)\b|\bok(?:ay)? to (?:apply|proceed|continue)\b)/i.test(
    closing,
  );
}

/** Why a pending auto-retry was cancelled before it ran (see the session's agent_end). */
export type VinciRetryCancelled = "new-input" | "compaction" | "extension-turn";
const RETRY_CANCELLED_REASONS: Record<VinciRetryCancelled, string> = {
  "new-input": "The retry was cancelled because new input arrived during the retry wait.",
  "compaction": "The retry was cancelled because compaction started during the retry wait.",
  "extension-turn": "The retry was cancelled because an extension started a new turn during the retry wait.",
};

/** The task's latest user request, skipping a continue-style prompt (CLI-113). */
function latestRequestText(messages: readonly unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = record(messages[index]);
    if (message?.role !== "user") continue;
    const content = message.content;
    const text = (typeof content === "string" ? content : Array.isArray(content) ? content.map((value) => {
      const part = record(value);
      return part?.type === "text" && typeof part.text === "string" ? part.text : "";
    }).join("\n") : "").trim();
    if (vinciContinuesRequest(text)) continue;
    return text;
  }
  return undefined;
}

type TaskClassification = Pick<VinciTaskOutcome, "state" | "reason" | "wrapUpInterrupted" | "cutOff">;

// Words that announce or admit more work; a closing summary that merely uses one costs a "type continue", not a false "done".
const MAY_LEAVE_WORK =
  /\b(?:let me|let['’]s|i['’]ll|will|going to|next|now(?:,| (?:for |on )?(?:step|the|let|i\b))|then|moving on|on to|remain(?:s|ing)?|still|left|later|not|no longer|cannot|never|unfinished|incomplete|pending|missing|skipped|fail(?:s|ed|ing|ure|ures)?|broken|errors?|step \d+)\b|n['’]t\b|(?:^|[.!?:]\s+|\n)\W*(?!\w*thing\b)\w+ing\b/i;
// What may follow the completed plan: looking, and the check that passed. Anything else may be more work.
const LOOKS_ONLY = new Set(["todo", "read", "grep", "find", "ls", "rerun_check"]);

/**
 * CLI-146: is the cut message provably the summary after the last step? Only when it is text alone that
 * hints at no work left, and the plan for this same request was confirmed complete before it, with nothing
 * asked and no other tool used since, except looking and the passed check. The todo tool's own "n/n done"
 * is the proof: it reopens a step whose check or review failed, so the model's arguments alone do not
 * count. When unsure the task is stopped: a needless "Type continue" is safe, a false "Done" is not.
 */
function cutMessageIsSummary(messages: readonly unknown[], cut: MessageLike, passedCommand: string): boolean {
  const text = assistantText(cut).trim();
  if (!text || MAY_LEAVE_WORK.test(text) || toolCalls(cut).length > 0) return false;
  const planCalls = new Set<unknown>();
  let planComplete = false;
  for (const value of messages) {
    const message = record(value);
    if (message === cut) break;
    if (message?.role === "user") planComplete = false;
    else if (message?.role === "assistant") {
      for (const call of toolCalls(message)) {
        if (call.name === "todo") planCalls.add(call.id);
        const passedCheck = call.name === "bash" && passedCommand !== "" &&
          String(record(call.arguments)?.command ?? "").trim() === passedCommand.trim();
        if (!LOOKS_ONLY.has(String(call.name)) && !passedCheck) planComplete = false;
      }
    } else if (message?.role === "toolResult" && planCalls.has(message.toolCallId)) {
      const count = assistantText(message).match(/^Plan(?: unchanged)? · (\d+)\/(\d+) done/);
      planComplete = message.isError !== true && count !== null && count[1] === count[2];
    }
  }
  return planComplete;
}

function toolCalls(message: MessageLike): Record<string, unknown>[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.map(record).filter((part): part is Record<string, unknown> => part?.type === "toolCall");
}

export function classifyVinciLocalTaskState(
  messages: readonly unknown[],
  changedFiles: readonly string[],
  verification: Readonly<VinciVerificationState>,
  requiredOperations = vinciRequiredOperations(messages),
  // Total tries when auto-retries ran out on a retryable error (see BuildOutcomeInput).
  exhaustedRetryTries?: number,
  retryCancelled?: VinciRetryCancelled,
  changeWasImpossible = false,
): TaskClassification {
  if (verification.variant === "terminal-unverifiable") {
    return { state: "BLOCKED", reason: verification.summary };
  }
  if (requiredOperations.length > 0) {
    const remaining = requiredOperations.length - 1;
    const additional = remaining > 0
      ? ` ${remaining} other required operation${remaining === 1 ? " remains" : "s remain"} unresolved.`
      : "";
    return { state: "BLOCKED", reason: `${requiredOperations[0].reason}${additional}` };
  }

  const assistants = assistantMessages(messages);
  const last = assistants.at(-1);
  const rawText = assistantText(last);
  const text = rawText.trim();
  const incompleteBehavioralAttempt = hasIncompleteVinciBehavioralAttempt(verification);
  const zeroCollection = hasVinciZeroCollectionAttempt(verification);
  const verificationPassed = verification.status === "passed" && !incompleteBehavioralAttempt;
  // A reply cut at the output limit (after Vinci's own continues) is cut like one that ended in an error.
  const outputLimit = last?.stopReason === "length";
  if (last?.stopReason === "error" || last?.stopReason === "aborted" || outputLimit) {
    const timeout = isVinciGatewayTimeout(last);
    const error = timeout
      ? vinciGatewayTimeoutText()
      : outputLimit
      ? "The reply was cut off at the output limit."
      : typeof last.errorMessage === "string"
        // CLI-147: the reason is saved and shown, and a provider can repeat the key. Mask before any shortening.
        ? vinciMaskSecrets(last.errorMessage, { render: renderSecretPlaceholder }).trim()
        : "";
    // "passed" is only set while verifiedRevision === mutationRevision (any later edit flips it
    // to stale), so verified changed work interrupted at the very end is complete — telling the
    // user BLOCKED here reads as a failed task when only the wrap-up died (observed live: a
    // provider stall after 21/21 tests passed produced a bare BLOCKED receipt).
    // CLI-146: a passed check covers the steps so far, not the ones a time limit, a dropped connection or
    // a stall cut off.
    const cutOff = timeout ? ("timeout" as const) : ("error" as const);
    const verifiedChange = verificationPassed && changedFiles.length > 0;
    if (verifiedChange && cutMessageIsSummary(messages, last, verification.command)) {
      const summary = verification.summary || "The direct check passed.";
      if (timeout) {
        const room = 240 - WRAP_UP_TIMEOUT_SENTENCE.length - 1;
        const summaryPart = summary.length > room ? `${summary.slice(0, room - 1)}…` : summary;
        return {
          state: "DONE",
          reason: `${summaryPart} ${WRAP_UP_TIMEOUT_SENTENCE}`,
          wrapUpInterrupted: "timeout",
        };
      }
      return {
        state: "DONE",
        reason: `${summary} The final wrap-up was interrupted (${
          error ? userFacingFailure(error) : "the task stopped early"
        }), but the verified work is complete.`.slice(0, 240),
      };
    }
    // The session exhausted its auto-retries on a retryable provider error: the stop must say
    // plainly how many tries were made (attempts used + the original call) and how to resume, not
    // just echo the raw provider string. The session sets the count only when the final error is
    // one its own retryable check accepted, so a later non-retryable error (e.g. 401) keeps its
    // own guidance. Still BLOCKED: a typed continue resumes.
    if (last?.stopReason === "error" && typeof exhaustedRetryTries === "number" && exhaustedRetryTries > 1) {
      return {
        state: "BLOCKED",
        reason: `Vinci could not reach the model after ${exhaustedRetryTries} tries (${
          error || "connection failed"
        }). Type continue to resume.`.slice(0, 240),
        cutOff,
      };
    }
    const failure = error ? userFacingFailure(error) : "The task stopped before completion.";
    // A caller superseded the pending retry: say so, rather than present the provider error alone.
    // The 240-character bound shortens the provider text, never the cancellation sentence.
    const cancellationNote = retryCancelled ? RETRY_CANCELLED_REASONS[retryCancelled] : undefined;
    if (cancellationNote) {
      const lead = `${failure}${/[.!?]$/.test(failure) ? "" : "."}`;
      const room = 240 - cancellationNote.length - 1;
      return {
        state: "BLOCKED",
        reason: `${lead.length > room ? `${lead.slice(0, room - 1)}…` : lead} ${cancellationNote}`,
        cutOff,
      };
    }
    if ((verifiedChange || outputLimit) && !timeout) {
      const next = `${changedFiles.length > 0 ? "Changes so far are kept. " : ""}Type continue to go on.`;
      const lead = `${failure}${/[.!?]$/.test(failure) ? "" : "."}`;
      const room = 240 - next.length - 1;
      return { state: "BLOCKED", reason: `${lead.length > room ? `${lead.slice(0, room - 1)}…` : lead} ${next}`, cutOff };
    }
    return { state: "BLOCKED", reason: failure, cutOff };
  }
  if (zeroCollection && !verification.requiredCommand) {
    return {
      state: "DONE_UNVERIFIED",
      reason:
        verification.summary ||
        `The attempted check (${verification.behavioralAttemptCommand || verification.command}) ran without executing tests, so nothing was verified.`,
    };
  }
  const blockedStatus = vinciBlockedStatusLine(rawText);
  if (blockedStatus) return { state: "BLOCKED", reason: blockedStatus.slice(0, 240) };
  if (/^\s*WAITING:/i.test(text)) return { state: "WAITING", reason: text.split("\n")[0].slice(0, 240) };
  // #10: verification being switched off never changes the STATE — it changes what we may say
  // about it. Two earlier attempts overrode the state and were both wrong: the first erased a
  // genuine current pass, the second downgraded doc-only work that never needed a check. The
  // remaining dishonesty is narrower and lives in the reason text below: claiming "no project
  // check was required" when the truth is "verification was off". Distinguishing changes that
  // NEEDED a check from ones that did not is tracked in #187.
  // CLI-113 (#361): a question answered with nothing changed, its check reported under the answer by
  // verification, ends as answered: the project's failing or unconfirmed check is what the user asked
  // about, not a task that stopped.
  // The recorded question must still be this task's live request (W2: never a stale flag), and
  // verification must be on (it is what recorded it).
  const answered = getVinciQuestionAnswered();
  const answeredQuestion = answered !== "" && latestRequestText(messages) === answered &&
    !vinciVerificationDisabled() && changedFiles.length === 0 &&
    verification.variant === "normal" && verification.mutationRevision === 0;
  if (verification.status === "failed" && !answeredQuestion) {
    // An honest environmental blocker often EXPLAINS first and puts its "Blocked:" line later (the
    // recovery instruction asks for "a line starting with Blocked:"). Quote that line as the receipt
    // reason — the raw verification summary showed "Command exited with code 1" (the crashed runner)
    // instead of the actual cause (found live 2026-07-16, pytest-not-installed).
    const blockedLine = text.match(/^\s*Blocked\s*[:—]\s*(.+)$/im);
    if (blockedLine) return { state: "BLOCKED", reason: `Blocked: ${blockedLine[1].trim()}`.slice(0, 240) };
    return { state: "BLOCKED", reason: verification.summary || "The recorded verification failed." };
  }
  if (incompleteBehavioralAttempt && !answeredQuestion) {
    return {
      state: "DONE_UNVERIFIED",
      reason:
        vinciIncompleteBehavioralAttemptSummary(verification) ||
        "A stronger behavioral check was attempted but did not produce a result.",
    };
  }
  if (changedFiles.some((file) => vinciCheckWarrantedPath(file)) && verification.status !== "passed") {
    // [#199] A run whose final words ask for the user's go-ahead is not done — it is WAITING, and
    // a headless caller must see exit 3, not 0 over held work ("Just confirm and I'll apply it" —
    // observed live). Only an otherwise-unverified outcome flips: verified work that closes with
    // a courtesy question stays DONE, and a missed phrasing merely keeps today's behavior.
    if (vinciFinalMessageAsksUser(text)) {
      return { state: "WAITING", reason: VINCI_ASK_HOLDING_REASON };
    }
    return {
      state: "DONE_UNVERIFIED",
      reason: verification.summary || "The project changed without a successful direct check.",
    };
  }
  // [#215] A run that changed nothing BECAUSE it is waiting on the user is the clearest WAITING
  // case in the contract — clearer than the changed-but-unverified one #199 already covers — and
  // it was exiting 0 with a "read-only task completed" receipt.
  // Scope honestly: on a ZERO-change run `status === "passed"` is nearly unreachable (a read-only
  // turn runs no checks), so unlike #199's branch this one reduces to the grammar alone. That is
  // the intended widening — a polite read-only turn CAN now exit 3 — and the grammar's accepted
  // residual (negations, quotations) is correspondingly less bounded here than it is for #199.
  if (changedFiles.length === 0 && verification.status !== "passed" && vinciFinalMessageAsksUser(text)) {
    // Deliberately state-neutral about what changed: the receipt's session-delta veto (#203) may
    // add files this turn did not touch, and a "nothing was changed" claim would then contradict
    // the file list on its own record.
    return { state: "WAITING", reason: VINCI_ASK_HOLDING_REASON };
  }
  const attemptedWrite = attemptedFileChange(messages);
  // CLI-175: the closing text can be honest ("I have no tool to edit") while a script reads DONE and exit 0.
  if (changeWasImpossible && changedFiles.length === 0 && !attemptedWrite && !answeredQuestion) {
    return { state: "BLOCKED", reason: VINCI_NO_CHANGE_REASON };
  }
  return {
    state: "DONE",
    reason: verification.status === "passed"
      ? verification.summary || "The direct check passed."
      : answeredQuestion
        ? "Answered without changing anything; the project's check did not pass or was not confirmed."
      : changedFiles.length > 0
        ? vinciVerificationDisabled()
          // [#187] Three-way honesty under the off switch, read from the EXPLICIT warranted-fact
          // (checkWarrantedRevision — recorded by the sites that know each change's paths), never
          // from mutationRevision alone: that is a shared staleness counter which undo bumps for
          // any revert and older recorders bumped for tracked doc edits, so treating it as
          // "warranted" produced affirmatively false receipts on doc-only sessions (caught in
          // review). warranted-fact recorded → say what was skipped; mutations happened but no
          // fact recorded → the old vague-but-true wording; no mutations at all → the doc-only
          // honest wording survives the switch.
          ? (verification.checkWarrantedRevision ?? -1) > 0
            ? "Changes this session warranted a project check, but verification is switched off."
            : verification.mutationRevision > 0
              ? "No project check was run for this change."
              : VINCI_DOC_ONLY_REASON
          : VINCI_DOC_ONLY_REASON
        : messages.some((value) => {
          const message = record(value);
          return message?.role === "toolResult" && Array.isArray(message.content) &&
            isVinciPlanRefusal(message.content.map((part) => {
              const content = record(part);
              return content?.type === "text" && typeof content.text === "string" ? content.text : "";
            }).filter(Boolean).join("\n"), message.details);
        })
          ? "No files changed: the attempted change did not go through."
          : attemptedWrite
          ? "No project changes are listed for this run, though the turn did write to a file."
          : "The requested read-only task completed without project changes.",
  };
}

/**
 * What the RECEIPT shows: a current remote acceptance verdict takes precedence, because it is the
 * more informative answer for a human reading the wrap-up. This never starts, retries, or
 * resubmits an acceptance job — and, per #171, it never decides the headless exit code either:
 * that is `classifyVinciLocalTaskState`'s job, combined conservatively at the call site.
 */
export function classifyVinciTaskState(
  messages: readonly unknown[],
  changedFiles: readonly string[],
  verification: Readonly<VinciVerificationState>,
  requiredOperations = vinciRequiredOperations(messages),
  exhaustedRetryTries?: number,
  retryCancelled?: VinciRetryCancelled,
  changeWasImpossible = false,
): TaskClassification {
  const remoteVerdict = requiredOperations.length ? undefined : currentRemoteVerdict(verification);
  if (remoteVerdict && !isAcceptancePassStatus(remoteVerdict.status)) return remoteVerdictOutcome(remoteVerdict);
  const local = classifyVinciLocalTaskState(messages, changedFiles, verification, requiredOperations, exhaustedRetryTries, retryCancelled, changeWasImpossible);
  // A remote pass agrees with verified work but cannot report the interrupted summary, nor finish a cut task.
  return remoteVerdict && !local.wrapUpInterrupted && !local.cutOff ? remoteVerdictOutcome(remoteVerdict) : local;
}

export function buildVinciTaskOutcome(input: BuildOutcomeInput): VinciTaskOutcome {
  const changedFiles = [...new Set(input.changedFiles)].sort();
  const requiredOperations = vinciRequiredOperations(
    input.messages,
    input.priorOperations,
    input.cwd,
    gitCheckpointDeclinedToolCallIds.get(input.taskId),
    shellWriteRedirectToolCallIds.get(input.taskId),
    compoundCheckStops.get(input.taskId),
  );
  const classified = classifyVinciTaskState(input.messages, changedFiles, input.verification, requiredOperations, input.exhaustedRetryTries, input.retryCancelled, input.changeWasImpossible);
  // [#5/#6] A hard stop (the no-progress latch, or any harness refusal of a finalization step) is
  // a machine fact that outranks the narrative: the model's closing "done" — and even a remote
  // VERIFIED_PASS — cannot turn a frozen session into DONE or DONE_UNVERIFIED, and a closing
  // question does not make it WAITING either (review BLOCK-4: every mode, every state). Observed
  // live: the latch locked every mutation, the record said DONE with changedFiles, the tree held
  // uncommitted work. An already-BLOCKED classification keeps its own, more specific reason.
  const hardStop = getVinciHardStop(input.taskId);
  const terminal =
    hardStop && classified.state !== "BLOCKED"
      // CLI-125: an orchestrate stop is built from fixed sentences (≤ ~320 chars) whose last one says
      // what to do next; cutting it at 240 would drop that sentence.
      ? { state: "BLOCKED" as const, reason: hardStop.reason.slice(0, hardStop.source === "orchestrate" ? 400 : 240) }
      : classified;
  const usageMessages = input.usageMessages ?? input.messages;
  const streamUsage = summarizeAssistantUsage(usageMessages);
  const responseKeys = assistantResponseKeys(usageMessages);
  // Double-count prevention is identity-based and defensive: normal agent-loop calls live only in
  // the assistant-message stream, while explicit extension/grader calls live in the accumulator.
  // If a response is accidentally reported to both, its provider + responseId matches a durable
  // assistant message and is excluded from the supplemental snapshot before totals are combined.
  const supplementalUsage = getVinciTaskUsageSnapshot(input.taskId, responseKeys);
  const declineCount = gitCheckpointDeclines.get(input.taskId) ?? 0;
  const requiredCommand = vinciRequiredVerificationCommand(input.verification).trim();
  const requiredStatus = getVinciRequiredCheckStatus(input.verification);
  const lockedPass = getVinciLockedPassCommand(input.verification).trim();
  const requiredCheck =
    terminal.state !== "DONE" && requiredCommand && requiredStatus
      ? { command: requiredCommand, status: requiredStatus, ...(lockedPass ? { passed: lockedPass } : {}) }
      : undefined;
  return {
    schemaVersion: SCHEMA_VERSION,
    taskId: input.taskId,
    ...terminal,
    changedFiles,
    // Not gated on the switch: these report what was actually recorded. Blanking them hid the name
    // of a check that genuinely ran and passed — the same evidence-vs-setting conflation narrowed
    // above. When nothing ran, the underlying values are already empty.
    verificationStatus: input.verification.status,
    verificationCommand: vinciVerificationCommand(input.verification),
    activeDurationMs: Math.max(0, input.activeDurationMs ?? 0),
    usage: combinedTaskUsage(streamUsage, supplementalUsage),
    supplementalUsage,
    assistantUsage: streamUsage,
    assistantResponseKeys: [...responseKeys],
    ...(requiredOperations.length > 0 ? { requiredOperations } : {}),
    ...(hardStop ? { hardStop: { source: hardStop.source, reason: hardStop.reason } } : {}),
    ...(declineCount > 0 ? { gitCheckpointDecline: { note: GIT_CHECKPOINT_DECLINE_NOTE, count: declineCount } } : {}),
    ...(requiredCheck ? { requiredCheck } : {}),
    recordedAt: (input.now ?? new Date()).toISOString(),
  };
}

function isTrimmedNonBlank(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

export function isVinciTaskOutcome(value: unknown): value is VinciTaskOutcome {
  const candidate = record(value);
  const decline = record(candidate?.gitCheckpointDecline);
  const requiredCheck = record(candidate?.requiredCheck);
  return (
    candidate?.schemaVersion === SCHEMA_VERSION &&
    typeof candidate.taskId === "string" &&
    (candidate.state === "DONE" ||
      candidate.state === "DONE_UNVERIFIED" ||
      candidate.state === "WAITING" ||
      candidate.state === "BLOCKED") &&
    typeof candidate.reason === "string" &&
    (candidate.wrapUpInterrupted === undefined || candidate.wrapUpInterrupted === "timeout") &&
    (candidate.cutOff === undefined || candidate.cutOff === "timeout" || candidate.cutOff === "error") &&
    (candidate.gitCheckpointDecline === undefined ||
      (decline?.note === GIT_CHECKPOINT_DECLINE_NOTE &&
        typeof decline.count === "number" && Number.isSafeInteger(decline.count) && decline.count > 0)) &&
    Array.isArray(candidate.changedFiles) &&
    candidate.changedFiles.every((file) => typeof file === "string") &&
    (candidate.verificationStatus === "none" ||
      candidate.verificationStatus === "stale" ||
      candidate.verificationStatus === "failed" ||
      candidate.verificationStatus === "passed") &&
    typeof candidate.verificationCommand === "string" &&
    (candidate.activeDurationMs === undefined ||
      (typeof candidate.activeDurationMs === "number" &&
        Number.isFinite(candidate.activeDurationMs) &&
        candidate.activeDurationMs >= 0)) &&
    typeof candidate.recordedAt === "string" &&
    isTaskUsageRecord(candidate.usage) &&
    (candidate.supplementalUsage === undefined || isVinciUsageSnapshot(candidate.supplementalUsage)) &&
    (candidate.assistantResponseKeys === undefined ||
      (Array.isArray(candidate.assistantResponseKeys) &&
        candidate.assistantResponseKeys.every((key) => typeof key === "string"))) &&
    (candidate.assistantUsage === undefined || isTaskUsageRecord(candidate.assistantUsage))
    && (candidate.requiredOperations === undefined ||
      (Array.isArray(candidate.requiredOperations) && candidate.requiredOperations.every(isVinciRequiredOperation)))
    && (candidate.requiredCheck === undefined ||
      (!Array.isArray(candidate.requiredCheck) &&
        candidate.state !== "DONE" &&
        (candidate.verificationStatus === "failed" || candidate.verificationStatus === "stale") &&
        isTrimmedNonBlank(requiredCheck?.command) &&
        (requiredCheck.status === "failed" || requiredCheck.status === "stale") &&
        (requiredCheck.passed === undefined || isTrimmedNonBlank(requiredCheck.passed))))
  );
}

export function isVinciFalseCompletionReport(value: unknown): value is VinciFalseCompletionReport {
  const candidate = record(value);
  return (
    candidate?.schemaVersion === SCHEMA_VERSION &&
    typeof candidate.reportId === "string" &&
    typeof candidate.taskId === "string" &&
    typeof candidate.outcomeRecordedAt === "string" &&
    (candidate.claimedState === "DONE" || candidate.claimedState === "DONE_UNVERIFIED") &&
    (candidate.verificationStatus === "none" ||
      candidate.verificationStatus === "stale" ||
      candidate.verificationStatus === "failed" ||
      candidate.verificationStatus === "passed") &&
    typeof candidate.verificationCommand === "string" &&
    Array.isArray(candidate.changedFiles) &&
    candidate.changedFiles.every((file) => typeof file === "string") &&
    typeof candidate.modelCalls === "number" &&
    Number.isFinite(candidate.modelCalls) &&
    candidate.modelCalls >= 0 &&
    Array.isArray(candidate.providers) &&
    candidate.providers.every((provider) => typeof provider === "string") &&
    Array.isArray(candidate.models) &&
    candidate.models.every((model) => typeof model === "string") &&
    typeof candidate.estimatedCostUsd === "number" &&
    Number.isFinite(candidate.estimatedCostUsd) &&
    candidate.estimatedCostUsd >= 0 &&
    typeof candidate.note === "string" &&
    typeof candidate.reportedAt === "string"
  );
}

/**
 * Read the latest durable child outcome with one initial attempt plus at most three retries.
 * Transient RPC failures back off for 100ms, 200ms, and 400ms; the retry loop is finite. A failed
 * lookup is distinct from a successful branch with no outcome so crew accounting never marks
 * incomplete usage as final.
 */
export async function readLatestVinciTaskOutcomeUsage(
  getEntries: () => Promise<{ entries: readonly unknown[] }>,
): Promise<{ entriesRead: boolean; usage?: VinciTaskUsage }> {
  const backoffMs = [100, 200, 400] as const;
  for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
    try {
      const { entries } = await getEntries();
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = record(entries[index]);
        if (
          entry?.type === "custom" &&
          entry.customType === VINCI_TASK_OUTCOME_ENTRY &&
          isVinciTaskOutcome(entry.data)
        ) {
          return {
            entriesRead: true,
            usage: {
              ...entry.data.usage,
              providers: entry.data.usage.providers.slice(),
              models: entry.data.usage.models.slice(),
            },
          };
        }
      }
      return { entriesRead: true };
    } catch {
      const delay = backoffMs[attempt];
      if (delay !== undefined) await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return { entriesRead: false };
}

export function setVinciTaskOutcome(outcome: VinciTaskOutcome | undefined): void {
  store.outcome = outcome;
  if (outcome?.supplementalUsage) hydrateVinciTaskUsage(outcome.taskId, outcome.supplementalUsage);
}

export function getVinciTaskOutcome(): Readonly<VinciTaskOutcome> | undefined {
  if (store.outcome?.assistantUsage) {
    const supplementalUsage = getVinciTaskUsageSnapshot(
      store.outcome.taskId,
      new Set(store.outcome.assistantResponseKeys ?? []),
    );
    store.outcome.supplementalUsage = supplementalUsage;
    store.outcome.usage = combinedTaskUsage(store.outcome.assistantUsage, supplementalUsage);
  }
  return store.outcome;
}

if (!store.usageSubscriptionInstalled) {
  store.usageSubscriptionInstalled = true;
  subscribeVinciTaskUsage((taskId) => {
    if (store.outcome?.taskId !== taskId) return;
    const refreshed = getVinciTaskOutcome();
    if (!refreshed) return;

    // Persist a complete replacement outcome rather than an incremental usage delta: receipt readers
    // already select the latest full outcome, and historical schema-v1 entries remain independently
    // valid without replaying a second event shape.
    const persisted: VinciTaskOutcome = {
      ...refreshed,
      usage: {
        ...refreshed.usage,
        providers: refreshed.usage.providers.slice(),
        models: refreshed.usage.models.slice(),
      },
      ...(refreshed.supplementalUsage
        ? {
            supplementalUsage: {
              calls: refreshed.supplementalUsage.calls.map((call) => ({
                ...call,
                usage: {
                  ...call.usage,
                  providers: call.usage.providers.slice(),
                  models: call.usage.models.slice(),
                },
              })),
            },
          }
        : {}),
      ...(refreshed.assistantUsage
        ? {
            assistantUsage: {
              ...refreshed.assistantUsage,
              providers: refreshed.assistantUsage.providers.slice(),
              models: refreshed.assistantUsage.models.slice(),
            },
          }
        : {}),
      ...(refreshed.assistantResponseKeys
        ? { assistantResponseKeys: refreshed.assistantResponseKeys.slice() }
        : {}),
      recordedAt: new Date().toISOString(),
    };
    store.outcome = persisted;
    try {
      vinciGlobal[USAGE_STORE_KEY]?.appendEntry?.(
        persisted.taskId,
        VINCI_TASK_OUTCOME_ENTRY,
        persisted,
      );
    } catch {
      // Late accounting must not break the completion path it observes.
    }
  });
}

// Display labels for the receipt widget and /usage — plain language, because "BLOCKED" tells a
// non-programmer a wall exists while "Stopped — needs you" tells them they are the next step, and
// "DONE-UNVERIFIED" reads as a failure when it means "done, please check it" (sweep language batch).
// DISPLAY ONLY: the state enum in the vinci-task-outcome event is the machine contract (corpus
// scoring, checkpoints) and never changes.
export function taskStateLabel(state: VinciTaskState): string {
  return state === "DONE"
    ? "Done"
    : state === "DONE_UNVERIFIED"
      ? "Done — please check it"
      : state === "WAITING"
        ? "Waiting for you"
        : "Stopped — needs you";
}

// DISPLAY ONLY, like taskStateLabel: the receipt line for a task whose narrower check passed while
// the required check failed or was not rerun after a change. The state enum is untouched.
export function partialVerificationLine(outcome: Readonly<VinciTaskOutcome>): string | undefined {
  if (outcome.state === "DONE") return undefined;
  const check = outcome.requiredCheck;
  if (!check?.passed?.trim() || !check.command?.trim()) return undefined;
  if (check.status === "failed") return `Partially verified: required check \`${check.command}\` failed`;
  if (check.status === "stale") return `Partially verified: required check \`${check.command}\` not run`;
  return undefined;
}

function tokenLabel(tokens: number): string {
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}m`;
}

export function formatVinciTaskUsage(usage: Readonly<VinciTaskUsage>): string {
  const promptTokens = usage.inputTokens + usage.cachedTokens + usage.cacheWriteTokens;
  const cachedPercent = promptTokens > 0 ? Math.round((usage.cachedTokens / promptTokens) * 100) : 0;
  const calls = `${usage.modelCalls} model call${usage.modelCalls === 1 ? "" : "s"}`;
  if (usage.telemetryUnavailable) return `${calls} · Usage unavailable`;
  return `${calls} · ${tokenLabel(promptTokens)} in / ${tokenLabel(usage.outputTokens)} out · ${cachedPercent}% cached · ~$${usage.estimatedCostUsd.toFixed(4)} estimated`;
}

export function formatVinciTaskDuration(milliseconds: number | undefined): string {
  return `${formatDuration(milliseconds ?? 0)} active`;
}
