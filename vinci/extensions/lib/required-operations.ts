import { basename, isAbsolute, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "./secrets.ts";

const BWRAP_STARTUP_DENIAL_LINE =
  /^(?:bwrap:\s*(?:(?:loopback:\s*)?Failed to create NETLINK_ROUTE socket:|Creating new namespace failed:|Can't create network socket:|No permissions to create new namespace\b|setting up uid map:|Failed to make \/ slave:|Can't (?:bind )?mount\b|Can't read \/proc\/\S*:)|(?:bwrap|bubblewrap):[^\n]{0,180}\b(?:creat(?:e|ing)|unshare|setup|setting up)[^\n]{0,80}\b(?:namespace|network|socket)\b[^\n]{0,80}\b(?:Operation not permitted|Permission denied|EPERM|EACCES)\s*$)/i;

export const VINCI_PLAN_FILE_REFUSAL = "Plan mode keeps plans in Vinci instead of writing project files.";
export const VINCI_PLAN_HEADLESS_REFUSAL = "Plan mode kept the project unchanged; no approval UI is available.";
export const VINCI_PLAN_CHANGE_REFUSAL = "Plan mode kept the project unchanged.";

// CLI-113 (#361): vinci-scope's refusal of an edit in a question/advisory task. The user asked for no
// change, so the refusal is the right outcome, not unfinished required work.
export const VINCI_ADVISORY_REFUSAL =
  "The user asked for an explanation, audit, plan, or recommendation—not an implementation. Keep this turn read-only and answer their question. Wait for an explicit action request such as 'implement it' before changing files.";

export function isVinciPlanRefusal(text: string, details: unknown): boolean {
  return record(details)?.vinciBlocked === true &&
    [VINCI_PLAN_FILE_REFUSAL, VINCI_PLAN_HEADLESS_REFUSAL, VINCI_PLAN_CHANGE_REFUSAL].includes(text);
}

export function vinciCheckpointPathFromInput(input: unknown): string | undefined {
  const args = record(input);
  const value = args?.path ?? args?.file_path;
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 1000) : undefined;
}

export function vinciRecoveredMutationRefusal(tool: string, input: unknown): string {
  const path = vinciCheckpointPathFromInput(input);
  const label = tool === "bash" ? "shell command" : path ? `${tool} ${path}` : `${tool} call`;
  return `This exact ${label} was recovered as already completed after the session interruption. Inspect its current state and continue without replaying it.`;
}

function sanitizeRefusalText(text: string): string {
  // Redact secrets first so vinciMaskSecrets's control-normalised detector catches disguised
  // secrets, then strip any remaining terminal escape sequences and control characters.
  const redacted = redactSecrets(text);
  // eslint-disable-next-line no-control-regex
  const stripped = stripVTControlCharacters(
    redacted
      .replace(/\x00/g, "")
      .replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x1b\\|\x07|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g, "")
      .replace(/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*(?:[\x40-\x7e]|$)/g, ""),
  );
  // eslint-disable-next-line no-control-regex
  return stripped.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "").replace(/\s+/g, " ").trim();
}

function boundedReason(reason: string): string {
  return sanitizeRefusalText(reason).slice(0, 200);
}

/** Recorded at the guard/scope decision site so closing lines never guess from refusal prose. */
export type VinciBlockDecision =
  | "said-no"
  | "dismissed"
  | "could-not-ask"
  | "clarify"
  | "scope-pause";

const BLOCK_DECISION_STORE_KEY = Symbol.for("vinci.required-operations.block-decisions");
const MAX_BLOCK_DECISION_TASKS = 200;
const MAX_BLOCK_DECISIONS_PER_TASK = 500;
type BlockDecisionStore = Map<string, Map<string, VinciBlockDecision>>;
type BlockDecisionGlobal = typeof globalThis & { [BLOCK_DECISION_STORE_KEY]?: BlockDecisionStore };
const blockDecisionGlobal = globalThis as BlockDecisionGlobal;
if (!(blockDecisionGlobal[BLOCK_DECISION_STORE_KEY] instanceof Map)) {
  blockDecisionGlobal[BLOCK_DECISION_STORE_KEY] = new Map();
}
const blockDecisionsByTask: BlockDecisionStore = blockDecisionGlobal[BLOCK_DECISION_STORE_KEY];

export function recordVinciBlockDecision(
  taskId: string,
  toolCallId: string | undefined,
  decision: VinciBlockDecision,
): void {
  if (!toolCallId) return;
  let decisions = blockDecisionsByTask.get(taskId);
  if (!decisions) {
    if (blockDecisionsByTask.size >= MAX_BLOCK_DECISION_TASKS) {
      const oldest = blockDecisionsByTask.keys().next().value;
      if (oldest !== undefined) blockDecisionsByTask.delete(oldest);
    }
    decisions = new Map();
    blockDecisionsByTask.set(taskId, decisions);
  }
  if (decisions.size >= MAX_BLOCK_DECISIONS_PER_TASK && !decisions.has(toolCallId)) {
    const oldest = decisions.keys().next().value;
    if (oldest !== undefined) decisions.delete(oldest);
  }
  decisions.set(toolCallId, decision);
}

export function getVinciBlockDecisions(taskId: string): ReadonlyMap<string, VinciBlockDecision> | undefined {
  return blockDecisionsByTask.get(taskId);
}

export function clearVinciBlockDecisions(taskId: string): void {
  blockDecisionsByTask.delete(taskId);
}

export function resetVinciBlockDecisions(): void {
  blockDecisionsByTask.clear();
}

function displayRefusalTarget(tool: string, target: string, cwd: string): string {
  if (tool === "bash") {
    const clean = sanitizeRefusalText(target).replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s&]+)\s*&&\s*/, "");
    return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
  }
  const rel = isAbsolute(target) ? relative(cwd, target) : target;
  const display = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : target;
  const clean = sanitizeRefusalText(display);
  if (clean.length <= 80) return clean;
  const name = sanitizeRefusalText(basename(display));
  return name.length <= 80 ? name : `${name.slice(0, 77)}...`;
}

/**
 * Turn a guard/scope block into one plain closing-box sentence from its recorded decision
 * without exposing instructions written for the model (CLI-116).
 */
function userRefusalOperationReason(
  tool: string,
  target: string,
  decision: VinciBlockDecision,
  cwd: string,
): string {
  const verb = tool === "bash" ? "run" : tool === "write" ? "write" : tool === "edit" ? "change" : "read";
  const shortTarget = displayRefusalTarget(tool, target, cwd);
  const subject = shortTarget ? `\`${shortTarget}\`` : tool === "bash" ? "that command" : "that file";
  switch (decision) {
    case "said-no":
      return `Did not ${verb} ${subject} because you said no.`;
    case "dismissed":
      return `Did not ${verb} ${subject} because the prompt was dismissed.`;
    case "could-not-ask":
      return `Did not ${verb} ${subject} because there was no way to ask.`;
    case "clarify":
      return `Did not ${verb} ${subject} because you asked to explain first.`;
    case "scope-pause":
      return `Did not ${verb} ${subject} because you paused to check the scope.`;
  }
}

/** Unfinished work for one request. Optional on older saved outcomes. */
export type VinciRequiredOperation = { key: string; tool: string; target: string; reason: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function isVinciRequiredOperation(value: unknown): value is VinciRequiredOperation {
  const item = record(value);
  return !!item && [item.key, item.tool, item.target, item.reason].every((field) => typeof field === "string" && field.length > 0);
}

/** A user explicitly continuing unfinished work keeps its operation scope. */
export function vinciContinuesRequest(text: string): boolean {
  return /^(?:please\s+)?(?:continue|resume|retry|try again)\b/i.test(text.trim());
}

export function vinciCarriesOperations(text: string, hasUnresolvedOperations: boolean): boolean {
  return vinciContinuesRequest(text) || (hasUnresolvedOperations &&
    /^(?:yes|y|yep|ok|okay|sure|go ahead|proceed|approved|do it|please do|yes please|please proceed|yes go ahead|yes, go ahead)[.!]?$/i.test(text.trim()));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const object = record(value);
  if (object) return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function vinciToolTextReportsFailure(text: string): boolean {
  if (/^\s*Successfully\b/i.test(text)) return false;
  return /could not find the exact text|no changes|validation failed|overlap|must match exactly/i.test(text);
}

/** Only paired results can complete an operation; prose never attests to execution. */
export function vinciRequiredOperations(
  messages: readonly unknown[],
  prior: readonly VinciRequiredOperation[] = [],
  cwd = process.cwd(),
  declinedCheckpointToolCallIds?: ReadonlySet<string>,
  shellWriteRedirectToolCallIds?: ReadonlySet<string>,
  blockDecisions?: ReadonlyMap<string, VinciBlockDecision>,
): VinciRequiredOperation[] {
  const pending = new Map(prior.map((operation) => [operation.key, operation]));
  const calls = new Map<string, {
    operation: VinciRequiredOperation;
    input: unknown;
    order: number;
    pendingBefore?: VinciRequiredOperation;
    pendingAfter?: VinciRequiredOperation;
    result?: string;
    ambiguous?: boolean;
    success?: boolean;
    shellWriteRedirect?: boolean;
  }>();
  const latestAttempt = new Map<string, number>();
  let serial = 0;
  for (const value of messages) {
    const message = record(value);
    if (!message) continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const value of message.content) {
        const part = record(value);
        if (part?.type !== "toolCall" || !["write", "edit", "read", "bash"].includes(String(part.name))) continue;
        const tool = String(part.name);
        if (tool === "bash" && typeof part.id === "string" && declinedCheckpointToolCallIds?.has(part.id)) continue;
        const order = ++serial;
        const args = record(part.arguments);
        const rawTarget = tool === "bash" ? args?.command : args?.path ?? args?.file_path;
        const validTarget = typeof rawTarget === "string" && rawTarget.trim().length > 0;
        const target = validTarget
          ? tool === "bash" ? rawTarget : resolve(cwd, rawTarget)
          : "unknown target";
        const key = validTarget
          ? fingerprint({ ...args, tool, cwd: resolve(cwd), ...(tool === "bash" ? { command: target, timeout: undefined } : { path: target }) })
          : `unpaired:${order}`;
        const pendingBefore = pending.get(key);
        const operation = { key, tool, target, reason: `Required ${tool} operation for "${boundedReason(target)}" has no completed tool result.` };
        if (!pending.has(key)) pending.set(key, operation);
        latestAttempt.set(key, order);
        if (typeof part.id !== "string" || !part.id || !validTarget) continue;
        const previous = calls.get(part.id);
        if (previous) {
          previous.ambiguous = true;
          continue;
        }
        calls.set(part.id, { operation, input: part.arguments, order, pendingBefore });
      }
    }
    if (message.role !== "toolResult" || typeof message.toolCallId !== "string" || !message.toolCallId) continue;
    const call = calls.get(message.toolCallId);
    if (!call) continue;
    const { operation } = call;
    if ((latestAttempt.get(operation.key) ?? 0) > call.order) continue;
    const text = Array.isArray(message.content) ? message.content.map((value) => {
      const part = record(value);
      return part?.type === "text" && typeof part.text === "string" ? part.text : "";
    }).filter(Boolean).join("\n") : "";
    const details = record(message.details);
    const softFailure = (operation.tool === "edit" || operation.tool === "write") && vinciToolTextReportsFailure(text);
    const failed = message.isError === true || details?.vinciBlocked === true || softFailure;
    const execution = record(details?.execution);
    const sandboxDeniedSignal = details?.sandboxDenied;
    const sandboxDenied =
      typeof sandboxDeniedSignal === "boolean"
        ? sandboxDeniedSignal
        : sandboxDeniedSignal !== undefined
          ? true
          : text.split(/\r?\n/).some((line) => line === "sandbox-exec: sandbox_apply: Operation not permitted" ||
              /^\/\S*\/(bash|sh): .+: Operation not permitted$/.test(line) ||
              BWRAP_STARTUP_DENIAL_LINE.test(line));
    const bashExit = operation.tool === "bash" && message.isError === true &&
      details?.vinciBlocked !== true && /^Command exited with code [1-9]\d*$/m.test(text) && !sandboxDenied;
    const success = !failed && (message.isError === false || message.isError === undefined) &&
      (message.toolName === undefined || message.toolName === operation.tool) &&
      (message.details == null || details !== undefined) &&
      (details?.vinciBlocked === undefined || typeof details.vinciBlocked === "boolean") &&
      Array.isArray(message.content) && message.content.every((value) => {
        const part = record(value);
        return part?.type === "text" ? typeof part.text === "string" :
          part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string";
      }) &&
      (operation.tool !== "bash" || (execution?.exitCode === 0 && execution.cwd === cwd &&
        (execution.originalCommand === true || (execution.originalCommand === false &&
          Array.isArray(execution.nonOriginalReasons) && execution.nonOriginalReasons.length > 0 &&
          execution.nonOriginalReasons.every((reason) => reason === "commandPrefix" || reason === "shellPath")))));
    const result = fingerprint({ failed, success, text, details });
    if (call.result === result) continue;
    if (call.result !== undefined && call.result !== result) call.ambiguous = true;
    call.result = result;
    call.success = success;
    call.shellWriteRedirect = operation.tool === "bash" && shellWriteRedirectToolCallIds?.has(message.toolCallId) === true && details?.vinciBlocked === true;
    if (call.ambiguous) {
      pending.set(operation.key, { ...operation, reason: `Required ${operation.tool} operation for "${boundedReason(operation.target)}" has conflicting tool results.` });
    } else if (isVinciPlanRefusal(text, details) || (details?.vinciBlocked === true && text === VINCI_ADVISORY_REFUSAL)) {
      if (call.pendingBefore) pending.set(operation.key, call.pendingBefore);
      else pending.delete(operation.key);
    } else if ((operation.tool === "write" || operation.tool === "edit") &&
      details?.vinciBlocked === true && text === vinciRecoveredMutationRefusal(operation.tool, call.input)) {
      pending.delete(operation.key);
    } else if (bashExit) {
      if (call.pendingBefore) pending.set(operation.key, call.pendingBefore);
      else pending.delete(operation.key);
    } else if (failed) {
      const decision = blockDecisions?.get(message.toolCallId);
      const userReason = details?.vinciBlocked === true && decision
        ? userRefusalOperationReason(operation.tool, operation.target, decision, cwd)
        : undefined;
      pending.set(operation.key, {
        ...operation,
        reason:
          userReason ??
          `Required ${operation.tool} operation for "${boundedReason(operation.target)}" failed: ${boundedReason(text.split(/\r?\n/).find((line) => line.trim()) || "the tool refused or failed before completion")}`,
      });
    } else if (success) {
      pending.delete(operation.key);
    }
    call.pendingAfter = pending.get(operation.key);
  }
  // A shell-write redirect is recovered only by a later completed structured mutation.
  // Wait for all results so conflicting recovery evidence cannot clear the refusal.
  let lastSuccessfulWrite = 0;
  for (const call of calls.values()) {
    if (call.success && !call.ambiguous && (call.operation.tool === "write" || call.operation.tool === "edit")) {
      lastSuccessfulWrite = Math.max(lastSuccessfulWrite, call.order);
    }
  }
  // Unwind repeated redirects without erasing a newer, unrelated refusal of the same command.
  for (const call of [...calls.values()].reverse()) {
    if (!call.shellWriteRedirect || call.ambiguous || call.order >= lastSuccessfulWrite ||
      !call.pendingAfter || pending.get(call.operation.key) !== call.pendingAfter) continue;
    if (call.pendingBefore) pending.set(call.operation.key, call.pendingBefore);
    else pending.delete(call.operation.key);
  }
  return [...pending.values()];
}
