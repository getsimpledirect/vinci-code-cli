import { isAbsolute, resolve } from "node:path";
import { createHash } from "node:crypto";
import { vinciMaskSecrets } from "@earendil-works/pi-coding-agent/vinci-mask";
import { visibleText } from "./cli-presentation.ts";
import { renderSecretPlaceholder } from "./secret-placeholders.ts";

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

// Mask before shortening via the light entry point so the receipt loads without the whole package (CLI-119).
function boundedReason(reason: string): string {
  return visibleText(vinciMaskSecrets(reason, { render: renderSecretPlaceholder })).replace(/\s+/g, " ").trim().slice(0, 200);
}

/**
 * The closing line for a call Vinci held before it ran. The refusal text is written for the model, so none of
 * it is shown, and the line does not say who refused or why: that cannot be read reliably from here (CLI-116).
 * A recorded shell-write redirect keeps its text: it tells the user where the file can be saved.
 */
function heldOperationReason(tool: string, target: string): string {
  const what = tool === "bash" ? "The command" : tool === "read" ? "Reading" : "The change to";
  return `${what} "${boundedReason(target)}" was not completed.`;
}

export type VinciCompoundCheck = { direct: string; post: string; postReadOnly: boolean; cwd: string };

/** Unfinished work for one request. Optional on older saved outcomes. */
export type VinciRequiredOperation = {
  key: string;
  tool: string;
  target: string;
  reason: string;
  compoundCheck?: VinciCompoundCheck;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function validCompoundCheck(value: unknown): VinciCompoundCheck | undefined {
  const check = record(value);
  if (!check || typeof check.direct !== "string" || !check.direct.trim() ||
    typeof check.post !== "string" || typeof check.postReadOnly !== "boolean" ||
    typeof check.cwd !== "string" || !isAbsolute(check.cwd)) return undefined;
  return check as VinciCompoundCheck;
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
  compoundStops?: ReadonlyMap<string, VinciCompoundCheck>,
): VinciRequiredOperation[] {
  const pending = new Map(prior.map((operation) => [operation.key, operation]));
  type Call = {
    operation: VinciRequiredOperation;
    input: unknown;
    order: number;
    msgIndex: number;
    pendingBefore?: VinciRequiredOperation;
    pendingAfter?: VinciRequiredOperation;
    result?: string;
    ambiguous?: boolean;
    success?: boolean;
    shellWriteRedirect?: boolean;
    compoundRefusal?: boolean;
  };
  type Attempt = { order: number; msgIndex: number; tool: string; target: string; call?: Call };
  const calls = new Map<string, Call>();
  const attempts: Attempt[] = [];
  const latestAttempt = new Map<string, number>();
  let serial = 0;
  for (const [msgIndex, value] of messages.entries()) {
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
        const attempt: Attempt = { order, msgIndex, tool, target };
        attempts.push(attempt);
        if (typeof part.id !== "string" || !part.id || !validTarget) continue;
        const previous = calls.get(part.id);
        if (previous) {
          previous.ambiguous = true;
          continue;
        }
        attempt.call = { operation, input: part.arguments, order, msgIndex, pendingBefore };
        calls.set(part.id, attempt.call);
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
    } else if (details?.vinciBlocked === true && !call.shellWriteRedirect) {
      const held: VinciRequiredOperation = { ...operation, reason: heldOperationReason(operation.tool, operation.target) };
      const check = operation.tool === "bash" ? validCompoundCheck(compoundStops?.get(message.toolCallId)) : undefined;
      if (check) {
        held.compoundCheck = check;
        call.compoundRefusal = true;
      }
      pending.set(operation.key, held);
    } else if (failed) {
      pending.set(operation.key, { ...operation, reason: `Required ${operation.tool} operation for "${boundedReason(operation.target)}" failed: ${boundedReason(text.split(/\r?\n/).find((line) => line.trim()) || "the tool refused or failed before completion")}` });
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
  // Only the last exact attempt in a later assistant message can prove recovery.
  // A missing result or an ordinary nonzero exit is never evidence of success.
  for (const op of pending.values()) {
    const check = validCompoundCheck(op.compoundCheck);
    if (op.tool !== "bash" || !check || check.cwd !== resolve(cwd)) continue;
    const refusal = attempts.find(({ call }) => call?.compoundRefusal && call.pendingAfter === op)?.call;
    if (refusal?.ambiguous || (!refusal && !prior.includes(op))) continue;
    const refusalMsgIndex = refusal?.msgIndex ?? -1;
    const passesAfter = (text: string): boolean => {
      let latest: Attempt | undefined;
      for (const attempt of attempts) {
        if (attempt.tool === "bash" && attempt.target === text && attempt.msgIndex > refusalMsgIndex &&
          (!latest || attempt.order > latest.order)) latest = attempt;
      }
      const call = latest?.call;
      return call?.result !== undefined && call.success === true && !call.ambiguous;
    };
    if (passesAfter(check.direct) && (check.post === "" || check.postReadOnly || passesAfter(check.post)) &&
      pending.get(op.key) === op) pending.delete(op.key);
  }
  return [...pending.values()];
}
