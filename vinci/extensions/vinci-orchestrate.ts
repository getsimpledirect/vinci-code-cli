/**
 * The Vinci orchestrator — the automation centerpiece. For a genuinely multi-part task, Vinci
 * TAKES CHARGE instead of grinding through it linearly: it breaks the task into a few concrete
 * parts, works them IN PARALLEL as focused sub-agents, REVIEWS each result (its own grader), and
 * SYNTHESIZES a single vetted plan/result — flagging anything that didn't pass review.
 *
 * Two ways in (the agentic vision):
 *  - AUTOMATIC: `orchestrate` is a TOOL the model invokes on its own when a task is clearly
 *    multi-part (build a feature, refactor across files, research-then-implement).
 *  - MANUAL: `/orchestrate <task>` runs it directly, rendered in its own panel.
 *
 * v1 sub-agents are focused `complete()` workers (the proven council/review machinery — testable
 * against the live gateway). v2 (VINCI_CODE_PLAN) upgrades them to real tool-using nested agents
 * via the pi-agent-core `Agent` primitive so they can read/edit/run on their own. The loop —
 * decompose → parallel work → grade → synthesize — is the part that stays.
 *
 * Additive: no core edits. Reuses Pi's resolved auth for the Vinci provider.
 */
import { classifyCompletionResult, complete, isRetryableAssistantError, type UserMessage } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BorderedLoader,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  DynamicBorder,
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, matchesKey, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { sanitizePlainInline, sanitizePlainText, vinciPlainPresentation } from "./lib/cli-presentation.ts";
import { canonicalVinciClass, vinciClassForCurrentKey } from "./lib/vinci-class.ts";
import { displaySafeText } from "./lib/secrets.ts";
import { recordVinciHardStop, vinciTaskIdOf } from "./lib/hard-stop.ts";
import { isVinciGatewayTimeout, TIMEOUT_CHARGE_SENTENCE } from "./lib/vinci-gateway-timeout.ts";
import { describeVinciModelError } from "./vinci-model-provenance.ts";
import { vinciBudgetBlockedMessage } from "./vinci-provider.ts";
import {
  installVinciUsageAccumulator,
  recordVinciTaskCall,
} from "./lib/usage-accumulator.ts";

// The current-model type, derived from the context (Model isn't re-exported by pi-coding-agent).
type CtxModel = NonNullable<ExtensionContext["model"]>;
type CompleteOpts = { apiKey: string; headers?: Record<string, string>; env?: Record<string, string>; signal?: AbortSignal };

const DECOMPOSER_SYSTEM =
  "You are Vinci's planner. Break the user's task into 2–5 concrete, mostly-independent parts that " +
  "could each be worked on separately. Output ONLY a numbered list — one part per line, each a short, " +
  "actionable objective (imperative, concrete). No preamble, no explanation, no code. If the task is " +
  "genuinely simple and single-step, output just one line.";

const WORKER_SYSTEM =
  "You are one focused sub-agent in a team. Do ONLY your assigned part of the larger task — thoroughly " +
  "and concretely. You have READ-ONLY tools (read, grep, find, ls): use them to look at the ACTUAL files " +
  "in this project before answering — don't guess at names, paths, or existing code. When you have what " +
  "you need, reply with your concrete result (approach + key code) as plain text, no more tool calls. " +
  "Assume a teammate will integrate your piece; do not restate the other parts.";

const GRADER_SYSTEM =
  "You are a strict reviewer. Judge whether the sub-agent's result actually accomplishes its assigned " +
  "part: correct, complete, and on-target. Reply with exactly 'PASS' or 'NEEDS WORK' on the FIRST line, " +
  "then one or two sentences naming the specific gap or confirming it's solid. Be terse.";

const SYNTH_SYSTEM =
  "You are the orchestrator integrating your team's work. Combine the reviewed parts into ONE coherent, " +
  "correct result for the overall task. Lean on the parts that passed review; fix or clearly flag any " +
  "that needed work — never paper over a gap. Lead with the decisive final result/plan, then a short " +
  "'## Notes' section for anything flagged or any follow-up. Concise, concrete, plain language.";

function textOf(resp: { content: Array<{ type: string; text?: string }> }): string {
  return resp.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

const um = (text: string): UserMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });

// The gateway rate-limits bursts (a 5-wide worker fan-out returns 429 "Server busy"). Retry those
// (and transient 5xx) with backoff, and cap how many run at once.
const RATE = /429|rate.?limit|server busy|overloaded|50[234]\b/i;
async function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

type ErrorShaped = { stopReason?: string; errorMessage?: string; errorCode?: string; provider?: string };

// CLI-124: a request refused for a reason that a resend cannot change: no credit, a bad key, or a
// refused request. Codes only as standalone numbers, as in pi-ai's retry classifier.
const REFUSED_REQUEST = /(?<![=\w.-])(?:400|401|403|404|413|422)(?![\w.-])|invalid_api_key|\brefusal\b/i;
// CLI-150: refusals of ONE request (its size, shape or content). The other parts can still succeed. Any sign of
// a key, access or model refusal in the same text makes it a refusal of the whole task.
const ONE_REQUEST_REFUSED = /(?<![=\w.-])(?:400|413|422)(?![\w.-])|\brefusal\b/i;
const EVERY_REQUEST_REFUSED = /(?<![=\w.-])(?:401|403|404)(?![\w.-])|invalid_api_key|api.?key|unauthori[sz]ed|permission|credit balance|model_not_found|\bmodel\b.{0,80}?\b(?:does not exist|not found|not (?:available|supported|allowed))\b|\b(?:unknown|invalid|unsupported|valid) model\b(?! (?:input|output|request|response))/i;
// Vinci's own per-request cost ceiling arrives as a 402, but it is about one request, not about the credit.
const COST_CEILING = "This request exceeds the per-request cost ceiling.";
const OTHER_PROVIDER_NO_CREDIT = /(?<![=\w.-])402(?![\w.-])|insufficient_quota|quota exceeded|out of budget|billing/i;

/**
 * CLI-124: the customer-facing reason when this error-shaped result can never succeed on a resend,
 * else undefined. A transient error (rate limit, 5xx, capacity, network: pi-ai's own retry classifier)
 * and the gateway's 120 s timeout are never final here. Vinci's billing refusals use the same rule and
 * wording as the main loop (vinciBudgetBlockedMessage), so an in-flight-budget or affordability 402
 * still waits and retries as before. An unknown error also keeps its retries.
 */
export function finalErrorReason(result: ErrorShaped, taskId = ""): string | undefined {
  return finalError(result, taskId)?.reason;
}

/** The final refusal, and in `oneRequest` the provider's cleaned text when it concerns only this one request (CLI-150). */
function finalError(result: ErrorShaped, taskId: string): { reason: string; oneRequest?: string } | undefined {
  if (result.stopReason !== "error" || !result.errorMessage) return undefined;
  if (isVinciGatewayTimeout(result as never)) return undefined;
  if (isRetryableAssistantError(result as never)) return undefined;
  const message = result.errorMessage;
  if (result.provider === "vinci") {
    // Not on Vinci's own retryable "max_tokens=402; please retry": the main loop's helper matches any 402.
    const numeric402 = /\b402\b/.test(message);
    const budget = vinciBudgetBlockedMessage(message, taskId);
    if (budget && (!numeric402 || /(?<![=\w.-])402(?![\w.-])/.test(message))) {
      return { reason: budget, ...(budget.startsWith(COST_CEILING) ? { oneRequest: budget } : {}) };
    }
  } else if (OTHER_PROVIDER_NO_CREDIT.test(message)) {
    return { reason: SPLIT_REFUSED(message) };
  }
  if (!REFUSED_REQUEST.test(message)) return undefined;
  const oneRequest = ONE_REQUEST_REFUSED.test(message) && !EVERY_REQUEST_REFUSED.test(message);
  return { reason: SPLIT_REFUSED(message), ...(oneRequest ? { oneRequest: refusalText(message) } : {}) };
}

export async function withRetry<T extends { stopReason?: string; errorMessage?: string; errorCode?: string; provider?: string }>(fn: () => Promise<T>, signal?: AbortSignal, tries = 5): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    if (signal?.aborted) throw new Error("aborted");
    try {
      const result = await fn();
      if (result.stopReason === "aborted") return result;
      // CLI-120: the gateway's own 120 s limit (code "timeout") is never resent: the same long request
      // would likely time out again, and every attempt is charged for what it streamed.
      if (result.stopReason === "error" && result.provider === "vinci" && result.errorCode === "timeout") return result;
      // CLI-124: no credit or a refused request: a resend cannot succeed, it only delays the real message.
      if (finalErrorReason(result) !== undefined) return result;
      // Check if result is error-shaped (stopReason="error") — if so, trigger a retry.
      if (result.stopReason === "error" && i < tries - 1) {
        last = new Error(result.errorMessage || `Completion ${result.stopReason}`);
        // Treat error-shaped results as transient failures worthy of retry, with backoff
        await waitForRetry(Math.min(8000, 1000 * 2 ** i), signal);
        continue;
      }
      return result;
    } catch (e) {
      last = e;
      if (i === tries - 1 || !RATE.test(e instanceof Error ? e.message : String(e))) throw e;
      // Exponential backoff (1s→8s) — the gateway's shared rate limit needs real breathing room.
      await waitForRetry(Math.min(8000, 1000 * 2 ** i), signal);
    }
  }
  throw last;
}
/** Run fn over items with at most `limit` in flight (keeps the gateway happy), preserving order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  // CLI-124: once one item throws, the other lanes start no new item (a final refusal must not be
  // followed by more calls). Items already running are waited for (CLI-150): their paid work is kept.
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i], i);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const lanes = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  const thrown = lanes.filter((lane): lane is PromiseRejectedResult => lane.status === "rejected").map((lane) => lane.reason);
  // A refusal that ends the whole task explains it better than one that concerns a single request.
  if (thrown.length) throw thrown.find((error) => error instanceof OrchestrationStoppedError && error.oneRequest === undefined) ?? thrown[0];
  return out;
}
const CONCURRENCY = 2;

/** Turn the planner's list into clean subtask strings; robust to numbered / bulleted / messy output. */
function parseSubtasks(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").trim())
    .filter((l) => l.length > 2 && !/^(here|these|plan|steps?)[:\s]/i.test(l))
    .slice(0, 5);
}

type Verdict = "pass" | "needs-work" | "unclear";
// The grader is told to lead with 'PASS' or 'NEEDS WORK'. Read the LEADING token — do NOT scan the
// line for stray keywords: a PASS explanation legitimately contains words like "missing pieces"
// ("...the missing helpers are clearly called out"), which would falsely flip it to needs-work.
export function parseVerdict(text: string): { verdict: Verdict; critique: string } {
  const clean = text.trim().replace(/^[^a-zA-Z]+/, ""); // strip leading markdown/punctuation
  const lead = clean.toLowerCase();
  const firstLine = clean.split("\n")[0];
  // "Correct, no issues." has no reservation in it.
  const judged = firstLine.replace(/\b(?:no|without(?: any)?)\s+(?:issues?|problems?|errors?)(?=\s*(?:[.,;:!]|$))|\bnothing (?:is )?missing\b/gi, "");
  let verdict: Verdict = "unclear";
  if (lead.startsWith("needs")) verdict = "needs-work";
  else if (/^pass(?:es|ed)?\b/.test(lead)) verdict = "pass";
  else if (/\bneeds?\s*work\b|\bfail(?:s|ed)?\b/i.test(firstLine)) verdict = "needs-work";
  // CLI-148: "This is not correct" contains "correct". A negated good word is a rejection; a good word
  // on a line with any other negation or a "but" is not clear enough to count as a pass.
  else if (/(?:\b(?:not|never|cannot|hardly)|n['’]t)\s+(?:\S+\s+){0,3}?(?:pass(?:es|ed)?|correct|solid)\b|\bincorrect\b/i.test(firstLine)) verdict = "needs-work";
  else if (/\b(?:not|no|none|never|cannot|nothing|but|however|except)\b|n['’]t\b/i.test(judged)) verdict = "unclear";
  else if (/\bpass(?:es|ed)?\b|\bcorrect\b|\bsolid\b/i.test(firstLine)) verdict = "pass";
  const rest = text.trim().split("\n").slice(1).join(" ").trim() || text.trim();
  return { verdict, critique: displaySafeText(rest).slice(0, 200) }; // masked before the cut
}

export type OrchestratedPart = { task: string; result: string; verdict: Verdict; critique: string; tier?: string };
export type OrchestrationFailure =
  | { kind: "synthesis"; timeout: boolean }
  | { kind: "part"; index: number; task: string; timeout: boolean; refused?: string };
export type Orchestration = { synthesis: string; parts: OrchestratedPart[]; failures: OrchestrationFailure[] };

// Auto-escalation ladder: when a part fails review, Vinci retries it on the next model up. A tier
// that isn't reachable just throws and we keep the current result; the retry call-site bounds latency.
type Registry = ExtensionContext["modelRegistry"];
const TIER_ORDER = ["forte"];
class CompletionClassificationError extends Error {
  readonly timeout?: boolean;

  constructor(message: string, timeout?: boolean) {
    super(message);
    this.timeout = timeout;
  }
}

/**
 * CLI-124: a final refusal (no credit, refused request). It ends the whole split task, unless `oneRequest` is set:
 * then only that request was refused, and a part or a review can fail alone (CLI-150). `parts` holds the work that
 * was finished before the stop.
 */
export class OrchestrationStoppedError extends Error {
  readonly reason: string;
  readonly oneRequest?: string;
  parts: OrchestratedPart[] = [];

  constructor(reason: string, oneRequest?: string) {
    super(reason);
    this.reason = reason;
    this.oneRequest = oneRequest;
  }
}

/** Throw OrchestrationStoppedError when this response is a final refusal; otherwise do nothing. */
function stopOnFinalError(result: ErrorShaped, taskId: string): void {
  const refusal = finalError(result, taskId);
  if (refusal) throw new OrchestrationStoppedError(refusal.reason, refusal.oneRequest);
}
// The retry worker runs a full multi-step tool loop, so it gets a longer budget than a single-call
// guard (loopbreak's 9s) — enough for legit exploration, but still bounding a slow route.
const ESCALATE_TIMEOUT_MS = 45000;
function nextTier(model: CtxModel, registry: Registry): CtxModel | null {
  const idx = TIER_ORDER.indexOf(canonicalVinciClass(model.id));
  if (idx < 0 || idx >= TIER_ORDER.length - 1) return null;
  return (vinciClassForCurrentKey(registry, model, TIER_ORDER[idx + 1]) as CtxModel | undefined) ?? null;
}

// Read-only tools for sub-agents: they can EXPLORE (read/grep/find/ls) but never write — so parallel
// sub-agents can't conflict, and there's nothing destructive to guard. The main agent does the writes.
function readOnlyTools(cwd: string): unknown[] {
  const mk = (f: (c: string) => unknown) => {
    try {
      return f(cwd);
    } catch {
      return null;
    }
  };
  return [mk(createReadTool), mk(createGrepTool), mk(createFindTool), mk(createLsTool)].filter(Boolean);
}

/** CLI-150: no call, first try or resend, is sent once another part met a refusal that ends the whole task. */
async function haltedCall(): Promise<never> {
  throw new Error("the split task has stopped");
}

/**
 * A sub-agent that actually explores the codebase: a manual complete() tool-loop over the read-only
 * tools (validated live — piccolo calls tools then answers from real file content). Bounded by
 * maxSteps so cost stays sane; forces a tool-less final answer if it runs out of exploration budget.
 */
async function toolLoopWorker(
  model: CtxModel,
  opts: CompleteOpts,
  overall: string,
  part: string,
  // biome-ignore lint/suspicious/noExplicitAny: AgentTools (structurally Tool[]) + ad-hoc message shapes.
  tools: any[],
  taskId: string,
  halted: () => boolean = () => false,
  maxSteps = 4,
): Promise<string> {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const messages: unknown[] = [um(`OVERALL TASK: ${overall}\n\nYOUR PART: ${part}`)];
  for (let step = 0; step < maxSteps; step++) {
    if (opts.signal?.aborted) return "";
    const resp = await withRetry(
      () => halted() ? haltedCall() : complete(model, { systemPrompt: WORKER_SYSTEM, messages: messages as never, tools }, { ...opts, maxTokens: 1200 }),
      opts.signal,
    );
    recordVinciTaskCall(taskId, resp, "orchestrate:worker");
    stopOnFinalError(resp, taskId);
    // biome-ignore lint/suspicious/noExplicitAny: content is a discriminated union; we filter toolCalls.
    const calls = (resp.content as any[]).filter((c) => c.type === "toolCall");
    if (calls.length === 0 || resp.stopReason === "error" || resp.stopReason === "aborted") {
      // A failed response can still contain a partial tool call.
      const status = classifyCompletionResult(resp);
      if (!status.ok) {
        throw new CompletionClassificationError(status.error || "Worker returned no valid content", isVinciGatewayTimeout(resp));
      }
      return textOf(resp);
    }
    messages.push(resp);
    for (const c of calls) {
      const tool = toolMap.get(c.name);
      let content: unknown = [{ type: "text", text: `unknown tool ${c.name}` }];
      let isError = true;
      if (tool) {
        try {
          const r = await tool.execute(c.id, c.arguments, opts.signal);
          content = r.content;
          isError = false;
        } catch (e) {
          content = [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }];
        }
      }
      messages.push({ role: "toolResult", toolCallId: c.id, toolName: c.name, content, isError });
    }
  }
  // Out of exploration budget → force a concrete final answer with no tools.
  const final = await withRetry(
    () => halted() ? haltedCall() : complete(model, { systemPrompt: `${WORKER_SYSTEM} You're out of exploration steps — give your best result now, no tool calls.`, messages: messages as never, tools: [] }, { ...opts, maxTokens: 1200 }),
    opts.signal,
  );
  recordVinciTaskCall(taskId, final, "orchestrate:worker-final");
  stopOnFinalError(final, taskId);
  const finalStatus = classifyCompletionResult(final);
  if (!finalStatus.ok) {
    throw new CompletionClassificationError(finalStatus.error || "Final answer returned no valid content", isVinciGatewayTimeout(final));
  }
  return textOf(final);
}

/** decompose → parallel tool-using sub-agents → grade each → synthesize. Shared by tool + command. */
export async function runOrchestrator(
  model: CtxModel,
  opts: CompleteOpts,
  task: string,
  cwd: string,
  registry: Registry,
  taskId: string,
  onPhase?: (msg: string) => void,
): Promise<Orchestration> {
  // CLI-150: set by the first refusal that ends the whole task. A call in flight may finish and its answer is kept.
  let halted = false;
  const call = async (systemPrompt: string, userText: string, maxTokens: number, source: string) => {
    const response = await withRetry(
      () => halted ? haltedCall() : complete(model, { systemPrompt, messages: [um(userText)] }, { ...opts, maxTokens }),
      opts.signal,
    );
    recordVinciTaskCall(taskId, response, source);
    stopOnFinalError(response, taskId);
    const status = classifyCompletionResult(response);
    if (!status.ok) {
      throw new CompletionClassificationError(status.error || "Completion returned no valid content", isVinciGatewayTimeout(response));
    }
    return response;
  };
  const grade = async (subtask: string, result: string) => {
    try {
      return parseVerdict(
        textOf(
          await call(
            GRADER_SYSTEM,
            `PART: ${subtask}\n\nRESULT:\n${result}`,
            200,
            "orchestrate:grading",
          ),
        ),
      );
    } catch (error) {
      if (error instanceof OrchestrationStoppedError && error.oneRequest === undefined) {
        halted = true;
        throw error;
      }
      if (halted || opts.signal?.aborted) return { verdict: "unclear" as const, critique: "" };
      if (error instanceof OrchestrationStoppedError) {
        return { verdict: "needs-work" as const, critique: "the review request was refused, so this part was not reviewed" };
      }
      if (!(error instanceof CompletionClassificationError)) console.warn(`Orchestrator review failed: ${describeVinciModelError(error)}`);
      return { verdict: "needs-work" as const, critique: "grader returned no usable output" };
    }
  };
  const aborted = () => opts.signal?.aborted ?? false;
  const tools = readOnlyTools(cwd);

  onPhase?.("Planning the approach…");
  let planText = "";
  try {
    planText = textOf(
      await call(
        DECOMPOSER_SYSTEM,
        task,
        400,
        "orchestrate:planning",
      ),
    );
  } catch (error) {
    if (!(error instanceof CompletionClassificationError)) throw error;
    console.warn(`Orchestrator planner returned no usable output: ${describeVinciModelError(error)}`);
  }
  if (aborted()) return { synthesis: "", parts: [], failures: [] };
  let subtasks = parseSubtasks(planText);
  if (subtasks.length < 2) subtasks = [task]; // simple/single → one part, still graded + synthesized

  onPhase?.(`Working ${subtasks.length} part${subtasks.length === 1 ? "" : "s"} (exploring the code)…`);
  // CLI-150: every part as far as it got, by plan position, so that no way of ending loses finished work.
  const progress: OrchestratedPart[] = subtasks.map((st) => ({ task: st, result: "", verdict: "unclear", critique: "" }));
  const stopped = (error: unknown): never => {
    if (error instanceof OrchestrationStoppedError) error.parts = progress;
    throw error;
  };
  let firstRefusal: OrchestrationStoppedError | undefined;
  const worked = await mapLimit(subtasks, CONCURRENCY, async (st, i) => {
    try {
      const result = await toolLoopWorker(model, opts, task, st, tools, taskId, () => halted);
      progress[i].result = result;
      return { task: st, result };
    } catch (error) {
      if (error instanceof OrchestrationStoppedError) {
        if (error.oneRequest === undefined) {
          halted = true;
          throw error;
        }
        firstRefusal ??= error;
        return { task: st, result: "", failure: { kind: "part" as const, index: i + 1, task: st, timeout: false, refused: error.oneRequest } };
      }
      if (!halted) console.warn(`Orchestrator worker failed for subtask "${displaySafeText(st)}": ${describeVinciModelError(error)}`);
      const timeout = error instanceof CompletionClassificationError && error.timeout === true;
      return { task: st, result: "", failure: { kind: "part" as const, index: i + 1, task: st, timeout } };
    }
  }).catch(stopped);
  // mapLimit preserves plan order even if the workers fail out of order.
  const failures: OrchestrationFailure[] = worked.flatMap((w) => w.failure ? [w.failure] : []);
  if (aborted()) return { synthesis: "", parts: progress, failures };
  // Every part refused: nothing to review or combine, so end as the first refusal says.
  if (firstRefusal && worked.every((w) => w.failure && "refused" in w.failure)) throw firstRefusal;

  onPhase?.("Reviewing each result…");
  const parts: OrchestratedPart[] = await mapLimit(worked, CONCURRENCY, async (w, i) => {
    // A refused part has no result, so a review of it would only cost a call.
    const review = w.failure && "refused" in w.failure
      ? { verdict: "needs-work" as const, critique: "its request was refused, so it produced no result" }
      : await grade(w.task, w.result);
    return Object.assign(progress[i], review);
  }).catch(stopped);
  if (aborted()) return { synthesis: "", parts, failures };

  // Auto-escalate: any part that didn't pass review is retried on a stronger serving class
  // if one is available. Vinci manages its own knobs — and tells you. The retry is latency-bounded
  // (ESCALATE_TIMEOUT_MS): a tier that isn't serving OR is too slow throws/times out and we keep the
  // current result.
  let noStrongerNotice: string | undefined;
  for (const p of parts.filter((x) => x.verdict === "needs-work")) {
    if (aborted()) break;
    let stronger = nextTier(model, registry);
    if (!stronger) {
      noStrongerNotice = "No stronger Vinci class was used; parts that need work retain their original results and review findings.";
      onPhase?.(noStrongerNotice);
    }
    while (stronger && !aborted()) {
      onPhase?.(`This part's tricky — bringing in ${stronger.name ?? stronger.id}…`);
      // Bound the whole stronger-tier retry worker: with no per-call timeout, a slow route could hang
      // here. On timeout the worker either throws (→ catch below) or returns empty (→ the guard below)
      // — either way we keep the current result (loopbreak/scope escalation idiom).
      const timeLimit = AbortSignal.timeout(ESCALATE_TIMEOUT_MS);
      // The user's stop ends this retry too.
      const escalateSignal = opts.signal ? AbortSignal.any([timeLimit, opts.signal]) : timeLimit;
      try {
        const better = await toolLoopWorker(stronger, { ...opts, signal: escalateSignal }, task, p.task, tools, taskId);
        if (escalateSignal.aborted) break; // timed out mid-worker → keep the current result, don't overwrite with a partial
        const v = await grade(p.task, better);
        p.result = better;
        // A part whose worker failed is no longer a failure once a stronger class produced it.
        if (better.trim()) {
          const index = parts.indexOf(p) + 1;
          const at = failures.findIndex((failure) => failure.kind === "part" && failure.index === index);
          if (at >= 0) failures.splice(at, 1);
        }
        p.verdict = v.verdict;
        p.critique = v.critique;
        p.tier = stronger.name ?? stronger.id;
        if (v.verdict === "pass") break; // good enough — stop climbing
      } catch (error) {
        if (error instanceof OrchestrationStoppedError && error.oneRequest === undefined) stopped(error);
        break; // this tier isn't serving (dormant) or timed out — keep the current result
      }
      stronger = nextTier(stronger, registry);
    }
  }
  if (aborted()) return { synthesis: "", parts, failures };

  onPhase?.("Bringing it together…");
  const material = parts
    .map((p, i) => `### Part ${i + 1}: ${p.task}\n**Review:** ${p.verdict}${p.critique ? ` — ${p.critique}` : ""}\n\n${p.result}`)
    .join("\n\n");
  let synthesis: string;
  try {
    const synth = await call(
      SYNTH_SYSTEM,
      `OVERALL TASK: ${task}\n\nThe reviewed parts:\n\n${material}`,
      2000,
      "orchestrate:synthesis",
    );
    synthesis = textOf(synth);
  } catch (error) {
    if (error instanceof OrchestrationStoppedError) stopped(error);
    if (!(error instanceof CompletionClassificationError) && !aborted()) console.warn(`Orchestrator summary failed: ${describeVinciModelError(error)}`);
    failures.push({ kind: "synthesis", timeout: error instanceof CompletionClassificationError && error.timeout === true });
    if (aborted()) return { synthesis: "", parts, failures };
    synthesis = parts.some((p) => p.result.trim())
      ? "Synthesis unavailable — the reviewed parts are shown as produced."
      : "The parts could not be combined, and no part produced a result.";
  }
  return { synthesis: noStrongerNotice ? `${noStrongerNotice}\n\n${synthesis}` : synthesis, parts, failures };
}

// CLI-125 customer sentences (PL-approved 2026-12-17). Text-only changes go here.
// The charge sentence is the shared CHAT-531 constant; it is added when ANY failed part or the summary hit the
// limit (a timed-out step is charged even when the sentence names other failures too).
export const SPLIT_SUMMARY_FAILED = "The final summary of the split task failed, so its parts were not combined into one result.";
export const SPLIT_SUMMARY_TIMED_OUT =
  "The final summary of the split task failed because it hit the 120-second limit, so its parts were not combined into one result.";
export const SPLIT_PARTS_FAILED = (label: string) => `${label} of the split task failed and produced no result.`;
export const SPLIT_PARTS_TIMED_OUT = (label: string, several: boolean) =>
  `${label} of the split task failed because ${several ? "they" : "it"} hit the 120-second limit and produced no result.`;
export const SPLIT_NEXT_STEP = "Try again, or ask only for what is missing.";
// CLI-124 (PL-approved 2026-12-18): a refused request that is not a Vinci billing refusal (those keep the main
// loop's text). The provider's text is shown with secrets masked and control characters and line breaks removed,
// and only then cut to 240 characters; nothing left → the sentence ends at "refused.".
const refusalText = (message: string) => displaySafeText(message).replace(/\s+/g, " ").trim().slice(0, 240).trim();
export const SPLIT_REFUSED = (message: string) => {
  const shown = refusalText(message);
  return shown
    ? `The split task stopped because the request was refused: ${shown}`
    : "The split task stopped because the request was refused.";
};

// CLI-150: added after the failed-parts sentence; short, because the task outcome cuts the whole reason.
export const SPLIT_PART_REFUSED = (index: number, shown: string) =>
  shown ? `The request for part ${index} was refused: ${shown.slice(0, 80).trim()}${/[.!?]$/.test(shown.slice(0, 80).trim()) ? "" : "."}` : `The request for part ${index} was refused.`;

/** Model-facing first line and the customer sentence (receipt, print stderr, /orchestrate) for failed work. */
export function failureNotice(failures: readonly OrchestrationFailure[]): { prefix: string; reason: string } {
  if (!failures.length) return { prefix: "", reason: "" };
  const synthesis = failures.find((failure) => failure.kind === "synthesis");
  const parts = failures.filter((failure) => failure.kind === "part");
  const clauses: string[] = [];
  const reasons: string[] = [];
  const anyLimit = failures.some((failure) => failure.timeout);
  if (synthesis) {
    clauses.push(`the final summary of this split task failed${synthesis.timeout ? " (it hit the 120-second limit)" : ""}, so the parts were not combined`);
    reasons.push(synthesis.timeout ? SPLIT_SUMMARY_TIMED_OUT : SPLIT_SUMMARY_FAILED);
  }
  if (parts.length) {
    const list = new Intl.ListFormat("en");
    const several = parts.length > 1;
    const label = `${several ? "Parts" : "Part"} ${list.format(parts.map((part) => String(part.index)))}`;
    const task = several ? "" : ` ("${sanitizePlainInline(parts[0].task).replace(/\s+/g, " ").slice(0, 80)}")`;
    const timedOut = parts.filter((part) => part.timeout);
    const allTimedOut = timedOut.length === parts.length;
    let timeout = "";
    if (allTimedOut) timeout = several ? " (they hit the 120-second limit)" : " (it hit the 120-second limit)";
    else if (timedOut.length) {
      timeout = ` (part${timedOut.length > 1 ? "s" : ""} ${list.format(timedOut.map((part) => String(part.index)))} hit the 120-second limit)`;
    }
    const refused = parts.filter((part) => part.refused !== undefined);
    const refusals = refused.map((part) => `; the request for part ${part.index} was refused${part.refused ? `: ${part.refused.replace(/\.$/, "")}` : ""}`).join("");
    clauses.push(`${label.toLowerCase()}${task} failed and produced no result${timeout}${refusals}`);
    reasons.push(allTimedOut ? SPLIT_PARTS_TIMED_OUT(label, several) : SPLIT_PARTS_FAILED(label));
    if (refused.length) reasons.push(SPLIT_PART_REFUSED(refused[0].index, refused[0].refused ?? ""));
  }
  if (anyLimit) reasons.push(TIMEOUT_CHARGE_SENTENCE);
  reasons.push(SPLIT_NEXT_STEP);
  return {
    prefix: `NOT FINISHED: ${clauses.join("; ")}. Do not report the task as done.\n\n`,
    reason: reasons.join(" "),
  };
}

/** /orchestrate's text when the run threw: a final refusal shows its own message (CLI-124), anything else the generic line. */
function orchestrationErrorText(error: unknown): string {
  return error instanceof OrchestrationStoppedError
    ? error.reason
    : "The orchestrator couldn't finish that one — mind trying again in a moment?";
}

// CLI-150: a worker's answer is at most 1200 tokens, so 6000 characters hold it whole unless a provider ignores that.
const PART_TEXT_LIMIT = 6000;

/** The text of every finished part, for a split task whose parts were not combined; "" when no part finished. */
export function finishedPartsText(parts: readonly OrchestratedPart[]): string {
  return parts
    .flatMap((p, i) => {
      // Masked before the cut, so that a key at the limit does not show its start.
      const text = displaySafeText(p.result).trim();
      if (!text) return [];
      const cut = text.length - PART_TEXT_LIMIT;
      const shown = cut > 0 ? `${text.slice(0, PART_TEXT_LIMIT)}\n[${cut} more characters of this part are not shown]` : text;
      const review =
        p.verdict === "pass" ? "passed" : p.verdict === "needs-work" ? `needs work${p.critique ? ` — ${p.critique}` : ""}` : p.critique ? "unclear" : "not reviewed";
      return [`### Part ${i + 1}: ${sanitizePlainInline(displaySafeText(p.task)).slice(0, 200)}\nReview: ${displaySafeText(review)}\n\n${shown}`];
    })
    .join("\n\n");
}

/** `text`, then the finished parts when their work is not in it already. */
function withFinishedParts(text: string, parts: readonly OrchestratedPart[]): string {
  const finished = finishedPartsText(parts);
  return finished ? `${text}\n\nFinished parts, not combined:\n\n${finished}` : text;
}

const synthesisFailed = (o: Orchestration) => o.failures.some((failure) => failure.kind === "synthesis");

/** What /orchestrate shows: the summary, or the finished parts when there is no summary. */
function orchestrationForDisplay(o: Orchestration): Orchestration {
  return synthesisFailed(o) ? { ...o, synthesis: withFinishedParts(o.synthesis, o.parts) } : o;
}

/** What /orchestrate shows when the run threw. */
function orchestrationFromError(error: unknown): Orchestration {
  const parts = error instanceof OrchestrationStoppedError ? error.parts : [];
  return { synthesis: withFinishedParts(orchestrationErrorText(error), parts), parts: [], failures: [] };
}

/** Compact, model-facing trace so the agent can act on what the orchestrator found. */
function traceForModel(o: Orchestration): string {
  const trace = o.parts
    .map((p, i) => `${i + 1}. [${p.verdict}] ${p.task}${p.tier ? ` · redone with ${p.tier}` : ""}${p.verdict === "needs-work" && p.critique ? ` (flag: ${p.critique})` : ""}`)
    .join("\n");
  const body = synthesisFailed(o) ? withFinishedParts(o.synthesis, o.parts) : o.synthesis;
  return `${body}\n\n---\nHow this was broken down (and reviewed):\n${trace}`;
}

const ORCH_PARAMS = Type.Object({
  task: Type.String({ description: "The multi-part task to take charge of: build/refactor/research-then-implement, etc." }),
});

// Reach the inner loader's setMessage() to show live phases (BorderedLoader wraps a Loader).
function setPhase(loader: BorderedLoader, msg: string): void {
  // biome-ignore lint/suspicious/noExplicitAny: private inner loader; TS-private only, present at runtime.
  (loader as any).loader?.setMessage?.(msg);
}

export default function (pi: ExtensionAPI) {
  installVinciUsageAccumulator(pi);
  // AUTOMATIC — a tool the model calls on its own for clearly multi-part work.
  pi.registerTool({
    name: "orchestrate",
    label: "Vinci Orchestrator",
    description:
      "Take charge of a genuinely MULTI-PART task: break it into a few concrete parts, work them in " +
      "parallel, review each result, and return one vetted, integrated plan/result. Use this for building " +
      "a feature, refactoring across several files, or research-then-implement work — NOT for a single " +
      "edit, a simple question, or a quick command (do those directly).",
    promptSnippet: "Decompose a multi-part task, work the parts in parallel, review each, and synthesize.",
    promptGuidelines: ["Prefer orchestrate for multi-part work; do single-step tasks directly."],
    parameters: ORCH_PARAMS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
      const details: { tool: string; failures: OrchestrationFailure[]; stopped?: string } = { tool: "orchestrate", failures: [] };
      if (!ctx.model) return { content: [{ type: "text", text: "Orchestration unavailable: no model selected." }], details };
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
      if (!auth.ok || !auth.apiKey) {
        return { content: [{ type: "text", text: "Orchestration unavailable: not signed in (run /login vinci)." }], details };
      }
      const taskId = vinciTaskIdOf(ctx);
      let o: Orchestration;
      try {
        o = await runOrchestrator(
          ctx.model,
          { apiKey: auth.apiKey, headers: auth.headers, env: auth.env, signal },
          params.task,
          ctx.cwd,
          ctx.modelRegistry,
          taskId,
        );
      } catch (error) {
        if (!(error instanceof OrchestrationStoppedError)) throw error;
        // CLI-124: stop at the first final refusal, with its own message, and never report it as done.
        details.stopped = error.reason;
        recordVinciHardStop(taskId, "orchestrate", error.reason);
        const text = `NOT FINISHED: the split task stopped after a request was refused; it cannot succeed by retrying. Do not report the task as done.\n\n${error.reason}`;
        return { content: [{ type: "text", text: withFinishedParts(text, error.parts) }], details };
      }
      details.failures = o.failures;
      const { prefix, reason } = failureNotice(o.failures);
      // CLI-144: a later split that succeeds never clears this; its parts are not the ones that were lost.
      if (o.failures.length) recordVinciHardStop(taskId, "orchestrate", reason);
      // No summary text at all: the task was stopped from outside, so there may be no failure to name.
      const text = o.synthesis
        ? prefix + traceForModel(o)
        : withFinishedParts((prefix || "NOT FINISHED: this split task was stopped before its parts were combined. Do not report the task as done.\n\n").trimEnd(), o.parts);
      return { content: [{ type: "text", text }], details };
    },
  });

  // MANUAL — /orchestrate <task>, rendered in its own panel with the breakdown + reviews.
  pi.registerCommand("orchestrate", {
    description: "Take charge of a multi-part task: break it down, work the parts, review each, synthesize",
    handler: async (args, ctx) => {
      const task = args.trim();
      if (ctx.mode !== "tui") return void ctx.ui.notify("The orchestrator needs interactive mode", "error");
      if (!task) return void ctx.ui.notify("Usage: /orchestrate <a multi-part task>", "info");
      if (!ctx.model) return void ctx.ui.notify("No model selected", "error");
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
      if (!auth.ok) return void ctx.ui.notify("error" in auth ? auth.error : "Not signed in — run /login vinci", "error");
      if (!auth.apiKey) return void ctx.ui.notify("Not connected to Vinci — type /login to connect.", "error");
      const model = ctx.model;
      const cwd = ctx.cwd;
      const registry = ctx.modelRegistry;
      const taskId = ctx.sessionManager.getSessionId();
      const opts: CompleteOpts = { apiKey: auth.apiKey, headers: auth.headers, env: auth.env };

      if (vinciPlainPresentation()) {
        ctx.ui.notify("Taking charge - planning...", "info");
        const result = await runOrchestrator(
          model,
          { ...opts },
          task,
          cwd,
          registry,
          taskId,
          (msg) => ctx.ui.notify(`Taking charge - ${sanitizePlainText(msg)}`, "info"),
        ).then(orchestrationForDisplay, orchestrationFromError);
        if (!result?.synthesis) return void ctx.ui.notify("Orchestration cancelled", "info");
        const markPlain = (v: Verdict) => (v === "pass" ? "pass" : v === "needs-work" ? "needs-work" : "pending");
        const breakdown = result.parts.length
          ? [
              "",
              "How I broke it down:",
              ...result.parts.map(
                (p, index) =>
                  `  ${index + 1}. [${markPlain(p.verdict)}] ${sanitizePlainInline(p.task)}${p.tier ? ` (${sanitizePlainInline(p.tier)})` : ""}`,
              ),
            ]
          : [];
        return void ctx.ui.notify(
          [...(result.failures.length ? [failureNotice(result.failures).reason] : []), "Vinci orchestrated this", sanitizePlainText(result.synthesis), ...breakdown].join("\n"),
          "info",
        );
      }

      let run: Promise<Orchestration> | undefined;
      let result = await ctx.ui.custom<Orchestration | null>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(tui, theme, "Taking charge · planning…");
        loader.onAbort = () => done(null);
        run = runOrchestrator(model, { ...opts, signal: loader.signal }, task, cwd, registry, taskId, (msg) => setPhase(loader, `Taking charge · ${msg}`));
        run
          .then((o) => done(o.synthesis ? orchestrationForDisplay(o) : null))
          .catch((error) => done(orchestrationFromError(error)));
        return loader;
      });

      const cancelled = !result;
      if (!result) {
        ctx.ui.notify("Orchestration cancelled", "info");
        // CLI-150: the first panel closes at once. When the run has ended, the parts that were already finished get
        // a panel of their own (a notice would be replaced by the next one).
        const ended = await run?.catch((error) => error instanceof OrchestrationStoppedError ? error : undefined);
        if (!ended || !finishedPartsText(ended.parts)) return;
        const reason = ended instanceof OrchestrationStoppedError ? ended.reason : "";
        result = { synthesis: withFinishedParts(reason, ended.parts).trim(), parts: [], failures: [] };
      }
      const shown = result;

      await ctx.ui.custom((_tui, theme, _kb, done) => {
        const container = new Container();
        const border = new DynamicBorder((s: string) => theme.fg("accent", s));
        const mark = (v: Verdict) => (v === "pass" ? "✓" : v === "needs-work" ? "⚠" : "·");
        container.addChild(border);
        const title = theme.fg("accent", theme.bold(cancelled ? "  Orchestration cancelled" : "  Vinci orchestrated this"));
        container.addChild(new Text(title, 1, 0));
        if (shown.failures.length) container.addChild(new Text(theme.fg("warning", `  ${failureNotice(shown.failures).reason}`), 1, 0));
        container.addChild(new Markdown(shown.synthesis, 1, 1, getMarkdownTheme()));
        if (shown.parts.length) {
          container.addChild(new Text(theme.fg("dim", "  How I broke it down:"), 1, 0));
          for (const p of shown.parts) {
            const badge = p.tier ? theme.fg("accent", `  ↑ ${p.tier}`) : "";
            container.addChild(new Text(theme.fg("dim", `  ${mark(p.verdict)} ${p.task}`) + badge, 1, 0));
          }
        }
        container.addChild(new Text(theme.fg("dim", "  Press Enter or Esc to close"), 1, 0));
        container.addChild(border);
        return {
          render: (width: number) => container.render(width),
          invalidate: () => container.invalidate(),
          handleInput: (data: string) => {
            if (matchesKey(data, "enter") || matchesKey(data, "escape")) done(undefined);
          },
        };
      });
    },
  });
}
