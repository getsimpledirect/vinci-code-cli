import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRetryableAssistantError, type OAuthCredentials, type OAuthLoginCallbacks } from "@earendil-works/pi-ai/compat";
import { RESUME_PROMPT } from "./lib/grader.ts";
import { VINCI_MODEL_NAMES } from "./lib/model-catalogue.ts";
import { setVinciConnection } from "./lib/ui-state.ts";
import { canonicalVinciClass } from "./lib/vinci-class.ts";
import { isVinciGatewayTimeout } from "./lib/vinci-gateway-timeout.ts";
import { VINCI_BILLING_URL, VINCI_GATEWAY_BASE_URL, VINCI_ONBOARDING_URL, VINCI_PLATFORM_BASE_URL } from "./vinci-links.ts";

/**
 * Vinci provider for Vinci Code — the default (and only) provider.
 *
 * AUTH = "Connect to Vinci" device pairing (RFC 8628). No API key to paste: `/login vinci`
 * opens the browser to platform.getsimpledirect.com/device, you authorize with one click,
 * and the CLI receives its own (revocable) key. The static VINCI_API_KEY stays as a
 * fallback/CI escape hatch only. Inference goes to the gateway (/api/v1); pairing goes to
 * the platform. Backend: vinci-chat #91 (device_pairings) + vinci-platform #2 (/api/device/*).
 */

// Shared, env-following endpoints from vinci-links (one resolution of VINCI_BASE_URL /
// VINCI_PLATFORM_URL for every extension) — no independent re-derivation here.
const BASE_URL = VINCI_GATEWAY_BASE_URL;
const PLATFORM_URL = VINCI_PLATFORM_BASE_URL;
const DEEPINFRA_BASE_URL = "https://api.deepinfra.com/v1/openai";
const VLLM_MODEL_ID = "Qwen/Qwen3.8-27B";
const FORT_MODEL_ID = "zai-org/GLM-5.2";
const FAR_FUTURE = 4102444800000; // 2100 — the minted key doesn't expire, so never auto-refresh.
const VINCI_TERMINAL_BUDGET_ERROR =
  /budget[_ -]?exhausted|insufficient[_ -]?quota|out of credits?|credit is used up|free allowance is used up|per-request spending limit/i;
const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_RETRY_AFTER_MS = 300_000;
// Print mode stops a run after three minutes without a sign of life, so a wait says that it goes on.
const WAIT_NOTICE_EVERY_MS = 60_000;
const MAX_IN_FLIGHT_RETRIES = 3;
const MAX_TOTAL_402_RETRIES = 10;
const CONTINUE_SMALLER_STEPS =
  "Your previous step was cut off by the 120-second limit before it finished. Work in smaller steps now: split large writes or edits into several smaller ones.";
const TERMINAL_BILLING_CODES = new Set(["balance_exhausted", "payment_failed", "free_daily_cap", "request_too_large"]);

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
};

function boundedRetryAfterMs(value: string | null | undefined, fallbackSeconds: number): number {
  const seconds = Number(value);
  return Math.min((Number.isFinite(seconds) && seconds >= 0 ? seconds : fallbackSeconds) * 1000, MAX_RETRY_AFTER_MS);
}

export function vinciAffordableTokenLimit(errorBodyOrMessage: string | undefined): number | undefined {
  const canonicalMatch = errorBodyOrMessage?.match(
    /You requested up to ([0-9][0-9,]*) tokens, but can only afford ([0-9][0-9,]*)(?![0-9,])/i,
  );
  const abbreviatedMatch = errorBodyOrMessage?.match(/\bcan (?:only )?afford ([0-9][0-9,]*) tokens?\b/i);
  const numericTexts = canonicalMatch
    ? [canonicalMatch[1], canonicalMatch[2]]
    : abbreviatedMatch
      ? [abbreviatedMatch[1]]
      : undefined;
  if (!numericTexts) return undefined;
  if (!numericTexts.every((value) => /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value))) return undefined;
  const tokenCounts = numericTexts.map((value) => Number(value.replaceAll(",", "")));
  const affordableTokens = tokenCounts.at(-1);
  return tokenCounts.every(Number.isSafeInteger) && affordableTokens !== undefined && affordableTokens > 0
    ? affordableTokens
    : undefined;
}

function parsedErrorBody(errorBodyOrMessage: string): Record<string, unknown> | undefined {
  try {
    // The completions normalizer prefixes structured HTTP 402 bodies with "402: ".
    // Decode that exact envelope without extracting JSON or status from arbitrary prose.
    const parsed: unknown = JSON.parse(errorBodyOrMessage.replace(/^402:\s*(?=\{)/, ""));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function structuredBudgetCode(errorBodyOrMessage: string): string | undefined {
  const parsed = parsedErrorBody(errorBodyOrMessage);
  const structuredError = parsed?.error;
  if (typeof structuredError === "object" && structuredError !== null) {
    const errorCode = (structuredError as Record<string, unknown>).code;
    if (typeof errorCode === "string" && errorCode) return errorCode;
  }
  return typeof parsed?.code === "string" ? parsed.code : undefined;
}

export function isInFlightBudgetExhausted(errorBodyOrMessage: string): boolean {
  return /in_flight_budget_exhausted/i.test(errorBodyOrMessage);
}

export function vinciRetryAfterMs(
  errorBodyOrMessage: string | undefined,
  retryAfterHeader?: string | null,
): number | undefined {
  let retryAfter = retryAfterHeader;
  if (!retryAfter && errorBodyOrMessage) {
    const parsed = parsedErrorBody(errorBodyOrMessage);
    const metadata = parsed?.metadata;
    if (typeof metadata === "object" && metadata !== null) {
      const headers = (metadata as Record<string, unknown>).headers;
      if (typeof headers === "object" && headers !== null) {
        const value = Object.entries(headers as Record<string, unknown>).find(
          ([name]) => name.toLowerCase() === "retry-after",
        )?.[1];
        if (typeof value === "string") retryAfter = value;
      }
    }
  }
  if (!retryAfter) return undefined;
  return boundedRetryAfterMs(retryAfter, 5);
}

/** The gateway's 403 for an account whose email isn't verified: one line that says where to do it. */
export function vinciEmailVerificationMessage(errorMessage: string): string | undefined {
  // Only this exact envelope counts, so prose that mentions the code is left alone.
  const code = structuredBudgetCode(errorMessage.replace(/^403:\s*(?=\{)/, ""));
  return code === "email_verification_required" ? `Verify your email to use Vinci: ${VINCI_ONBOARDING_URL}` : undefined;
}

/** Whole seconds from a 429's Retry-After, in ms. Anything else, or 12 days and more, counts as no header. */
export function vinciRateLimitWaitMs(retryAfterHeader: string | null | undefined): number | undefined {
  const value = retryAfterHeader?.trim() ?? "";
  if (!/^\d{1,6}$/.test(value)) return undefined;
  return Number(value) * 1000 || undefined;
}

function terminalBudgetMessage(taskId: string): string {
  const resume = SAFE_TASK_ID.test(taskId) ? `, then run \`vinci resume ${taskId}\`` : "";
  return (
    "BLOCKED: budget — Vinci usage credits are unavailable for this request. Your checkpoint is saved. " +
    `Review or restore credits at ${VINCI_BILLING_URL}${resume}.`
  );
}

/**
 * Indicative DeepInfra rates in USD per million tokens, from classes.yaml@94c6811d.
 * Fortissimo is a compatibility alias of Forte, including its estimates.
 * The account is billed server-side from the actual route.
 *
 * `auto` has no single true price, because the class it resolves to varies per account. It carries
 * the default class's rates as an indicative figure.
 * cacheWrite equals the input rate ($0.15 for Auto/Mezzo, $0.90 for Forte): the catalogue
 * supplies no separate cache-write price, so estimates treat those tokens as normal input.
 */
const CLASS_COSTS: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  // Auto estimates use the server default class, Mezzo; billing is resolved server-side.
  auto: { input: 0.15, output: 0.50, cacheRead: 0.03, cacheWrite: 0.15 },
  mezzo: { input: 0.15, output: 0.50, cacheRead: 0.03, cacheWrite: 0.15 },
  forte: { input: 0.90, output: 4.00, cacheRead: 0.20, cacheWrite: 0.90 },
};

export function vinciClassModel(id: string, name: string) {
  const effectiveId = canonicalVinciClass(id);
  return {
    id: effectiveId,
    name: effectiveId !== id ? "Vinci Forte" : name,
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: null, medium: "none", high: "high", xhigh: "xhigh" },
    input: ["text", "image"] as Array<"text" | "image">,
    contextWindow: 900_000,
    maxTokens: 32_768,
    cost: CLASS_COSTS[effectiveId] ?? CLASS_COSTS.auto,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      sendSessionAffinityHeaders: true,
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
      supportsStrictMode: false,
      supportsLongCacheRetention: false,
      thinkingFormat: "openai" as const,
    },
  };
}

/**
 * Compose a terminal message for a Vinci billing refusal.
 * Accepts either a full error body (for structured codes) or just the error message text (for backward compat).
 * 
 * @param errorBodyOrMessage - Either the full error body (string) or raw error message
 * @param taskId - Session/task ID for resume command
 * @returns A terminal-appropriate message if this is a budget/billing error, or undefined if not
 */
export function vinciBudgetBlockedMessage(errorBodyOrMessage: string | undefined, taskId: string): string | undefined {
  if (!errorBodyOrMessage) return undefined;

  const code = structuredBudgetCode(errorBodyOrMessage);
  if (
    !TERMINAL_BILLING_CODES.has(code ?? "") &&
    (isInFlightBudgetExhausted(errorBodyOrMessage) ||
      vinciAffordableTokenLimit(errorBodyOrMessage) !== undefined)
  ) {
    return undefined;
  }

  // Route based on structured code if present
  if (code) {
    const resume = SAFE_TASK_ID.test(taskId) ? `, then run \`vinci resume ${taskId}\`` : "";
    switch (code) {
      case "balance_exhausted":
        return `BLOCKED: budget — Vinci credits are exhausted. Review or restore credits at ${VINCI_BILLING_URL}.`;
      case "payment_failed":
        return `BLOCKED: payment — Update your payment method at ${VINCI_BILLING_URL} to restore access.`;
      case "free_daily_cap":
        return `BLOCKED: daily limit — Your daily free allowance is exhausted. Try again after midnight UTC, or add credits or a plan at ${VINCI_BILLING_URL}.`;
      case "request_too_large":
        return "This request exceeds the per-request cost ceiling. Try a smaller request.";
      case "capacity":
        return "Vinci is at capacity right now. Your checkpoint is saved. Try again in a moment.";
    }
  }

  // Fallback to legacy text-based detection for older gateways / non-structured paths
  if (!/\b402\b/.test(errorBodyOrMessage) && !VINCI_TERMINAL_BUDGET_ERROR.test(errorBodyOrMessage)) return undefined;
  return terminalBudgetMessage(taskId);
}

const SIGN_IN_TIMEOUT_MS = 30_000;
const SIGN_IN_START_TRIES = 3;
const SIGN_IN_MAX_PAUSE_MS = 30_000;
/** The server lets an unconfirmed key lapse after ten minutes; stop trying to confirm it well before that. */
const SIGN_IN_CONFIRM_MS = 120_000;

/** One sign-in request, read to its end. No response when none came whole: no connection, too slow, or a server error. */
async function signInRequest(
  path: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<{ response?: Response; text?: string; retryAfter?: string | null }> {
  const timeout = AbortSignal.timeout(SIGN_IN_TIMEOUT_MS);
  try {
    const response = await fetch(`${PLATFORM_URL}${path}`, {
      ...init,
      method: "POST",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 408 || response.status >= 500) return { retryAfter: response.headers.get("retry-after") };
    return { response, text: await response.text() };
  } catch {
    if (signal?.aborted) throw new Error("Sign-in cancelled.");
    return {};
  }
}

/** Tells the server that the new key arrived. Until then the key has a ten-minute life, so a lost one ends by itself. */
async function confirmSignInKey(key: string, signal: AbortSignal | undefined): Promise<void> {
  const deadline = Date.now() + SIGN_IN_CONFIRM_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Sign-in cancelled.");
    const { response, retryAfter } = await signInRequest(
      "/api/device/token/claim",
      { headers: { Authorization: `Bearer ${key}` } },
      signal,
    );
    // 404: a server without this step, which gave the key no end date.
    if (response?.ok || response?.status === 404) return;
    if (response && response.status !== 429) break;
    const pause = boundedRetryAfterMs(retryAfter ?? response?.headers.get("retry-after"), 5);
    await sleep(Math.min(Math.max(pause, 1000), SIGN_IN_MAX_PAUSE_MS), signal);
  }
  throw new Error("Vinci couldn't confirm the sign-in. Run /login vinci again.");
}

/**
 * The device-authorization login. Starts a pairing, shows the user the code + URL (Pi
 * renders this natively via onDeviceCode), then polls until they authorize in the browser.
 * Returns the minted vinci_live_ key as the credential (getApiKey → cred.access).
 */
async function loginVinci(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  let start: Awaited<ReturnType<typeof signInRequest>> = {};
  for (let attempt = 1; !start.response && attempt <= SIGN_IN_START_TRIES; attempt++) {
    if (attempt > 1) await sleep(2000, callbacks.signal);
    if (callbacks.signal?.aborted) throw new Error("Sign-in cancelled.");
    start = await signInRequest("/api/device/code", {}, callbacks.signal);
  }
  if (!start.response) throw new Error("Couldn't reach Vinci to start signing in. Check your connection and run /login vinci again.");
  if (!start.response.ok) throw new Error(`Couldn't start pairing (${start.response.status}). Try again in a moment.`);
  const d = JSON.parse(start.text ?? "") as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    interval?: number;
    expires_in?: number;
  };

  // Native device-code prompt: "Go to <uri> and enter <code>". The user typing the code on
  // the page (which also warns + requires an explicit confirm) is the anti-phishing control.
  callbacks.onDeviceCode({
    userCode: d.user_code,
    verificationUri: d.verification_uri,
    intervalSeconds: d.interval,
    expiresInSeconds: d.expires_in,
  });

  let intervalMs = Math.max(1, d.interval ?? 5) * 1000;
  const deadline = Date.now() + (d.expires_in ?? 600) * 1000;
  let waitingNotified = false;
  let unreachable = false;
  let unreachableNotified = false;

  while (Date.now() < deadline) {
    if (callbacks.signal?.aborted) throw new Error("Sign-in cancelled.");
    await sleep(intervalMs, callbacks.signal);
    if (callbacks.signal?.aborted) throw new Error("Sign-in cancelled.");

    const { response: res, text, retryAfter } = await signInRequest(
      "/api/device/token",
      {
        headers: { "Content-Type": "application/json" },
        // `claim`: the key lapses by itself unless confirmSignInKey says it arrived.
        body: JSON.stringify({ device_code: d.device_code, claim: true }),
      },
      callbacks.signal,
    );
    unreachable = !res;
    if (!res) {
      // The code in the browser is still good, so one failed check does not end the sign-in.
      if (!unreachableNotified) {
        callbacks.onProgress?.("Vinci isn't answering right now. Still trying…");
        unreachableNotified = true;
      }
      if (retryAfter) intervalMs = Math.max(intervalMs, Math.min(boundedRetryAfterMs(retryAfter, 5), SIGN_IN_MAX_PAUSE_MS));
      continue;
    }

    if (res.status === 429) {
      // Rate-limited — honor Retry-After and keep polling.
      intervalMs = Math.max(intervalMs, boundedRetryAfterMs(res.headers.get("retry-after"), 5));
      continue;
    }

    let body: { access_token?: string; error?: string; error_description?: string } = {};
    try {
      body = JSON.parse(text ?? "") ?? {};
    } catch {
      // Not JSON: the checks below end the sign-in.
    }

    if (res.ok && body.access_token) {
      await confirmSignInKey(body.access_token, callbacks.signal);
			setVinciConnection("signed-in");
      return { access: body.access_token, refresh: "", expires: FAR_FUTURE };
    }
    if (body.error === "authorization_pending") {
      if (!waitingNotified) {
        callbacks.onProgress?.("Waiting for you to authorize in the browser…");
        waitingNotified = true;
      }
      continue;
    }
    if (body.error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (body.error === "expired_token") throw new Error("The pairing expired — run /login vinci again.");
    throw new Error(body.error_description || body.error || "Pairing failed. Run /login vinci again.");
  }
  if (unreachable) throw new Error("Couldn't reach Vinci to finish signing in. Check your connection and run /login vinci again.");
  throw new Error("Pairing timed out — run /login vinci again.");
}

export default function (pi: ExtensionAPI) {
  let pendingResponseStatus: number | undefined;
  let pending402RetryAfterMs: number | undefined;
  let pending429WaitMs: number | undefined;
  let retryDelayMs: number | undefined;
  // When the gateway takes requests again after a 429. A point in time, not a duration: the core's own
  // backoff (2, 4, 8 s) runs first and counts towards it.
  let rateLimitedUntil: number | undefined;
  let affordableTokenLimit: number | undefined;
  let affordabilityRetryAttempted = false;
  let inFlightRetryCount = 0;
  let total402RetryCount = 0;
  let timeoutResume: "awaiting-input" | "next-request" | undefined;

  pi.registerProvider("vinci", {
    name: "Vinci (SimpleDirect)",
    baseUrl: BASE_URL,
    apiKey: "$VINCI_API_KEY", // fallback / CI escape hatch — OAuth creds take precedence
    api: "openai-completions",
    // Plain model names also feed footer, usage and receipts. /model alone adds live details.
    // `auto` still lets the gateway resolve the account's class without an explicit override.
    models: Object.entries(VINCI_MODEL_NAMES).map(([id, name]) => vinciClassModel(id, name)),
    oauth: {
      name: "Vinci",
      login: loginVinci,
      // The minted key doesn't expire or refresh; return creds unchanged if Pi ever asks.
      refreshToken: async (cred: OAuthCredentials) => cred,
      getApiKey: (cred: OAuthCredentials) => cred.access,
    },
  });

  // Internal qualification only. Production users continue through the managed Vinci gateway, so
  // no provider credential becomes a CLI setting or ships with the app. This direct lane exists to
  // prove Forte behavior without exposing a direct-provider route in the managed product.
  if (process.env.VINCI_DEEPINFRA_QUALIFICATION === "1") {
    pi.registerProvider("deepinfra", {
      name: "DeepInfra (Vinci internal qualification)",
      baseUrl: DEEPINFRA_BASE_URL,
      apiKey: "$VINCI_INTERNAL_DEEPINFRA_API_KEY",
      api: "openai-completions",
      models: [
        {
          id: FORT_MODEL_ID,
          name: "Vinci Forte (GLM 5.2 qualification)",
          reasoning: true,
          thinkingLevelMap: { off: null, minimal: null, low: null, medium: "none", high: "high", xhigh: "xhigh" },
          input: ["text"],
          contextWindow: 1_000_000,
          // Keep the client cap conservative until the production route's long-output behavior is
          // qualified end to end; this is not a claim about the model's architectural maximum.
          maxTokens: 32_768,
          cost: { input: 0.93, output: 3, cacheRead: 0.18, cacheWrite: 0.93 },
          compat: {
            supportsStore: false,
            supportsDeveloperRole: false,
            supportsReasoningEffort: true,
            maxTokensField: "max_tokens",
            supportsStrictMode: false,
            supportsLongCacheRetention: false,
            thinkingFormat: "openai" as const,
          },
        },
      ],
    });
  }

  pi.on("after_provider_response", (event, ctx) => {
    pendingResponseStatus = undefined;
    pending402RetryAfterMs = undefined;
    pending429WaitMs = undefined;
    if (ctx.model?.provider !== "vinci") return;
    pendingResponseStatus = event.status;
    if (event.status >= 200 && event.status < 300) {
      retryDelayMs = undefined;
      rateLimitedUntil = undefined;
      affordableTokenLimit = undefined;
      affordabilityRetryAttempted = false;
      inFlightRetryCount = 0;
      return;
    }
    if (event.status !== 402 && event.status !== 429) {
      return;
    }
    const retryAfter = Object.entries(event.headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    if (event.status === 429) {
      pending429WaitMs = vinciRateLimitWaitMs(retryAfter);
      return;
    }
    pending402RetryAfterMs = vinciRetryAfterMs(undefined, retryAfter);
  });

  pi.on("session_start", () => {
    timeoutResume = undefined;
  });

  pi.on("agent_end", (event) => {
    const last = event.messages.filter((message) => message.role === "assistant").at(-1);
    timeoutResume = !event.willRetry && last && isVinciGatewayTimeout(last) ? "awaiting-input" : undefined;
  });

  pi.on("input", (event, ctx) => {
    const pending = timeoutResume === "awaiting-input";
    timeoutResume = undefined;
    if (!RESUME_PROMPT.test(event.text)) return;
    if (!pending) {
      // After a restart only the last message on this branch can arm a continuation.
      try {
        const last = ctx.sessionManager.getBranch()
          .filter((entry) => entry.type === "message")
          .map((entry) => entry.message)
          .at(-1);
        if (last?.role !== "assistant" || !isVinciGatewayTimeout(last)) return;
      } catch {
        return;
      }
    }
    timeoutResume = "next-request";
  });

  pi.on("before_provider_request", async (event, ctx) => {
    // Consume before any await or early return so a retry cannot inherit the instruction.
    const smallerSteps = timeoutResume === "next-request";
    timeoutResume = undefined;
    // A transport failure without a response must not inherit a previous call's status/header.
    pendingResponseStatus = undefined;
    pending402RetryAfterMs = undefined;
    pending429WaitMs = undefined;
    if (ctx.model?.provider !== "vinci") {
      retryDelayMs = undefined;
      rateLimitedUntil = undefined;
      affordableTokenLimit = undefined;
      return;
    }
    if (retryDelayMs !== undefined) {
      const delayMs = retryDelayMs;
      retryDelayMs = undefined;
      const signal = ctx.signal;
      await sleep(delayMs, signal);
      // The provider SDK observes the aborted signal before issuing the HTTP request.
      if (signal?.aborted) return;
    }
    // Without a signal (a /compact between runs) Esc could not end the wait: send at once, as before, and
    // keep the time for the next request that has one.
    const waitSignal = ctx.signal;
    if (rateLimitedUntil !== undefined && waitSignal) {
      const waitMs = rateLimitedUntil - Date.now();
      rateLimitedUntil = undefined;
      if (waitMs > 0) {
        // The clock can be set back meanwhile; never wait longer than the cap.
        let left = Math.min(waitMs, MAX_RETRY_AFTER_MS);
        while (left > 0) {
          const notice = `Vinci is busy. Trying again in ${Math.ceil(left / 1000)} s.`;
          // Without a screen print mode writes it to stderr, and each notice counts as activity there.
          ctx.ui.notify(ctx.hasUI ? `${notice} Press Esc to stop.` : notice, "info");
          const step = ctx.hasUI ? left : Math.min(left, WAIT_NOTICE_EVERY_MS);
          await sleep(step, waitSignal);
          if (waitSignal.aborted) return;
          left -= step;
        }
      }
    }
    if (typeof event.payload !== "object" || event.payload === null) return;
    const original = event.payload as Record<string, unknown>;
    let payload = typeof original.model === "string"
      ? { ...original, model: canonicalVinciClass(original.model) }
      : original;
    // CLI-120: the first request after a typed continue that follows the gateway's 120 s timeout
    // carries one instruction line, in this outgoing payload only (never stored); max_tokens unchanged.
    // It goes at the END, on the last user message (the typed continue): the system prompt and the
    // earlier messages stay byte-identical, so the prompt-cache prefix still hits. No extra system
    // message: some served chat templates reject a system message that is not first.
    if (smallerSteps && Array.isArray(payload.messages)) {
      const messages: unknown[] = [...payload.messages];
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "user") continue;
        const content = (message as { content?: unknown }).content;
        if (typeof content === "string") {
          messages[index] = { ...message, content: `${content}\n\n${CONTINUE_SMALLER_STEPS}` };
        } else if (Array.isArray(content)) {
          messages[index] = { ...message, content: [...content, { type: "text", text: CONTINUE_SMALLER_STEPS }] };
        } else {
          break;
        }
        payload = { ...payload, messages };
        break;
      }
    }
    if (affordableTokenLimit === undefined) return payload === original ? undefined : payload;
    const currentMaxTokens = payload.max_tokens;
    const maxTokens = affordableTokenLimit;
    affordableTokenLimit = undefined;
    return {
      ...payload,
      max_tokens: typeof currentMaxTokens === "number" ? Math.min(currentMaxTokens, maxTokens) : maxTokens,
    };
  });

  // Self-hosted vLLM lane — an OpenAI-compatible deployment on hardware we already rent, used by
  // the worker fleet so a task's inference does not depend on a metered third-party key.
  // Registered on
  // CREDENTIAL PRESENCE, not on a separate opt-in flag, because the worker spawns the launcher with
  // `--provider vllm` as a CLI arg and never sets VINCI_PROVIDER (see vinci/worker/run.mjs) —
  // a flag-gated registration would be absent in exactly the process that needs it. The clean room
  // forwards both vars for this provider and nothing else (vinci/worker/cleanroom.mjs).
  //
  // Every field below is MEASURED against the live server (GET /v1/models + probe requests), not
  // inferred from the model card; see vinci/test/vllm-provider-integration.mjs for the values
  // and what each probe returned.
  if (process.env.VLLM_API_KEY && process.env.VLLM_BASE_URL) {
    pi.registerProvider("vllm", {
      name: "Vinci-Served-Qwen-3.8-27B",
      // No hardcoded host: the deployment URL is per-environment and a rented hostname does not
      // belong in the client. The launcher refuses the lane when this is unset.
      baseUrl: process.env.VLLM_BASE_URL,
      apiKey: "$VLLM_API_KEY",
      api: "openai-completions",
      models: [
        {
          id: VLLM_MODEL_ID,
          name: "Vinci-Served-Qwen-3.8-27B",
          reasoning: true,
          // MEASURED accepted set is exactly { low, medium } -- and getting here took two passes,
          // so the reasoning is recorded rather than the conclusion alone. The server validates
          // reasoning_effort TWICE and the two layers disagree: a pydantic Literal accepts
          // none|low|medium|high, and the reasoning parser behind it accepts xhigh|medium|low. Only
          // low and medium clear both. Worse, the parser's own 400 text advertises "xhigh
          // (default)" -- a value the pydantic layer rejects outright, so the error message names
          // an input that can never succeed. Trusting that message over the probe result is exactly
          // what shipped a `high -> "xhigh"` map that passed every offline test and then 400'd on
          // the first real request.
          //
          // bin/vinci passes `--thinking high` on EVERY launch, so the high row is the one that
          // runs in production; it maps to "medium", the highest value this server actually takes.
          // `off: null` omits the field entirely, which is accepted (200).
          thinkingLevelMap: {
            off: null,
            minimal: "low",
            low: "low",
            medium: "medium",
            high: "medium",
            xhigh: "medium",
          },
          input: ["text"],
          // max_model_len reported by GET /v1/models. Not 128k, and not the Qwen3 card's figure —
          // this deployment is served with a 32k window and a longer request is refused.
          contextWindow: 32_768,
          // The model spends output tokens on `reasoning` BEFORE any content, so a tight cap
          // returns content:null with finish_reason "length". Kept well clear of that floor.
          maxTokens: 8_192,
          // Zero because the tokens are not separately billed to us; the hardware is rented either
          // way. NOTE the consequence for the worker: a task's `budget_usd` limit is derived from
          // reported cost, so on this provider it never trips and `max_runtime_s` is the ONLY
          // binding limit. Worker envelopes on this lane must set one they can live with.
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          compat: {
            supportsStore: false,
            // role "developer" is a 400 ("Unexpected message role") on this server.
            supportsDeveloperRole: false,
            supportsReasoningEffort: true,
            maxTokensField: "max_tokens",
            supportsStrictMode: true,
            supportsLongCacheRetention: false,
            thinkingFormat: "openai" as const,
          },
        },
      ],
    });
  }

  // Normalize managed-gateway terminal errors into actionable CLI states. Budget failures never
  // route around the account ledger: the durable Pi session is the checkpoint and resume target.
  const VINCI_OVERFLOW = /maximum context length|context window|too long/i;
  pi.on("message_end", (event, ctx) => {
    const m = event.message;
    if (m.role !== "assistant") return;
    const responseStatus = pendingResponseStatus;
    const retryAfterMs = pending402RetryAfterMs;
    const rateLimitWaitMs = pending429WaitMs;
    pendingResponseStatus = undefined;
    pending402RetryAfterMs = undefined;
    pending429WaitMs = undefined;
    if (m.stopReason !== "error") return;
    if (m.provider !== "vinci" && ctx.model?.provider !== "vinci") return;
    retryDelayMs = undefined;
    affordableTokenLimit = undefined;
    const em = m.errorMessage ?? "";
    const verifyEmail = responseStatus === 403 ? vinciEmailVerificationMessage(em) : undefined;
    if (verifyEmail) return { message: { ...m, errorMessage: verifyEmail } };
    const inFlightBudgetExhausted = isInFlightBudgetExhausted(em);
    const terminalBilling = TERMINAL_BILLING_CODES.has(structuredBudgetCode(em) ?? "") ||
      (!inFlightBudgetExhausted && vinciAffordableTokenLimit(em) === undefined && VINCI_TERMINAL_BUDGET_ERROR.test(em));
    const affordableTokens = responseStatus === 402 && !terminalBilling ? vinciAffordableTokenLimit(em) : undefined;
    if (!terminalBilling && (inFlightBudgetExhausted ||
      (responseStatus === 402 && retryAfterMs !== undefined && affordableTokens === undefined))) {
      const retryReason = inFlightBudgetExhausted ? "OpenRouter's in-flight request limit" : "The provider's requested retry window";
      if (inFlightRetryCount < MAX_IN_FLIGHT_RETRIES && total402RetryCount < MAX_TOTAL_402_RETRIES) {
        inFlightRetryCount++;
        total402RetryCount++;
        retryDelayMs = retryAfterMs ?? vinciRetryAfterMs(em);
        return {
          message: {
            ...m,
            errorMessage: `${retryReason} is temporary; please retry your request on this same model (${inFlightRetryCount}/${MAX_IN_FLIGHT_RETRIES}).`,
          },
        };
      }
      return {
        message: {
          ...m,
          errorMessage:
            total402RetryCount >= MAX_TOTAL_402_RETRIES
              ? `BLOCKED: provider — Vinci stopped retrying after ${MAX_TOTAL_402_RETRIES} HTTP 402 retries in this session. Your checkpoint is saved.`
              : `BLOCKED: provider — ${retryReason} did not clear after ${MAX_IN_FLIGHT_RETRIES} retries. Your checkpoint is saved.`,
        },
      };
    }
    if (affordableTokens !== undefined) {
      if (!affordabilityRetryAttempted && total402RetryCount < MAX_TOTAL_402_RETRIES) {
        affordabilityRetryAttempted = true;
        total402RetryCount++;
        affordableTokenLimit = affordableTokens;
        return {
          message: {
            ...m,
            errorMessage: `OpenRouter can serve this request with max_tokens=${affordableTokens}; please retry your request once on this same model with the reduced limit.`,
          },
        };
      }
      affordableTokenLimit = undefined;
      return { message: { ...m, errorMessage: terminalBudgetMessage(ctx.sessionManager.getSessionId()) } };
    }
    const budgetMessage = vinciBudgetBlockedMessage(em, ctx.sessionManager.getSessionId());
    if (budgetMessage) return { message: { ...m, errorMessage: budgetMessage } };

    // A 429 that names its wait. Only one the core retries by itself: an account limit stays final.
    if (rateLimitWaitMs !== undefined && isRetryableAssistantError(m)) {
      if (rateLimitWaitMs > MAX_RETRY_AFTER_MS) {
        // Trying again sooner would only be refused again. No retryable wording in this text.
        // Hours from 61 minutes on, also because the retry rule reads "429 minutes" as an HTTP status.
        const minutes = Math.ceil(rateLimitWaitMs / 60_000);
        const wait = minutes <= 60 ? `${minutes} minutes` : `${Math.ceil(minutes / 60)} hours`;
        return {
          message: { ...m, errorMessage: `Vinci takes no more requests from this account for about ${wait}.` },
        };
      }
      rateLimitedUntil = Date.now() + rateLimitWaitMs;
      return;
    }

    // Make Pi's auto-compaction recognize vLLM's context-window errors so `/compact` can recover.
    if (em.includes("context_length_exceeded")) return;
    if (!VINCI_OVERFLOW.test(em)) return;
    return { message: { ...m, errorMessage: `context_length_exceeded: ${em}` } };
  });
}
