// CLI-160: a 429 that names its wait is waited out. CLI-159: an unverified email gets one clean line.
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti/static";

delete process.env.VINCI_BASE_URL;
const here = dirname(fileURLToPath(import.meta.url));
const loader = createJiti(import.meta.url, { moduleCache: false, fsCache: false, tryNative: false });
const provider = await loader.import(resolve(here, "../extensions/vinci-provider.ts"), { default: false });
const retry = await loader.import(resolve(here, "../../packages/ai/src/utils/retry.ts"), { default: false });
const guidance = await loader.import(resolve(here, "../../packages/coding-agent/src/core/auth-guidance.ts"), { default: false });

const BUSY = '429: {"message":"Too many requests.","type":"rate_limit_error","code":"rate_limited"}';
const VERIFY = '403: {"message":"To use Vinci Managed, verify your email.","type":"permission_error","code":"email_verification_required"}';
const PAYLOAD = { model: "forte", max_tokens: 100, messages: [] };

function fixture({ provider: name = "vinci", hasUI = true, signal = new AbortController().signal } = {}) {
  const handlers = new Map();
  provider.default({ registerProvider() {}, on: (event, handler) => handlers.set(event, handler) });
  const notes = [];
  const ctx = {
    model: { provider: name, id: "forte" },
    sessionManager: { getSessionId: () => "wait-test" },
    hasUI,
    signal: signal ?? undefined, // null: a request outside a run, as /compact sends it
    ui: { notify: (text) => notes.push(text) },
  };
  return {
    ctx,
    notes,
    request: () => handlers.get("before_provider_request")({ payload: PAYLOAD }, ctx),
    respond: (status, headers = {}) => handlers.get("after_provider_response")({ status, headers }, ctx),
    async fail(errorMessage) {
      const message = { role: "assistant", stopReason: "error", provider: name, model: "forte", errorMessage };
      return (await handlers.get("message_end")({ message }, ctx))?.message ?? message;
    },
  };
}

/** Virtual time for Date.now and setTimeout. */
function virtualClock() {
  const real = { now: Date.now, set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const timers = new Map();
  let now = 1_000_000;
  let id = 0;
  Date.now = () => now;
  globalThis.setTimeout = (callback, delay = 0) => (timers.set(++id, { at: now + delay, callback }), id);
  globalThis.clearTimeout = (timer) => timers.delete(timer);
  return {
    timers,
    async advance(ms) {
      now += ms;
      for (const [timer, { at, callback }] of [...timers]) {
        if (at <= now) {
          timers.delete(timer);
          callback();
        }
      }
      await nextTurn();
    },
    restore() {
      Date.now = real.now;
      globalThis.setTimeout = real.set;
      globalThis.clearTimeout = real.clear;
    },
  };
}

async function withClock(run) {
  const clock = virtualClock();
  try {
    await run(clock);
  } finally {
    clock.restore();
  }
}

/** Starts a request and reports whether it has gone out yet. */
function start(f) {
  const state = { sent: false };
  state.done = f.request().then(() => { state.sent = true; });
  return state;
}

test("W1 a 429 with Retry-After is waited out, counted from the reply", () => withClock(async (clock) => {
  const f = fixture();
  await f.respond(429, { "Retry-After": "40" });
  const message = await f.fail(BUSY);
  assert.equal(message.errorMessage, BUSY, "W1 the text stays");
  assert.equal(retry.isRetryableAssistantError(message), true, "W1 the core still retries");
  await clock.advance(2000); // the core's own backoff
  const next = start(f);
  await clock.advance(37_999);
  assert.equal(next.sent, false, "W1 must not send before 40 s");
  await clock.advance(1);
  assert.equal(next.sent, true, "W1 must send at 40 s, not at 42 s");
  assert.deepEqual(f.notes, ["Vinci is busy. Trying again in 38 s. Press Esc to stop."]);
  const later = start(f);
  await clock.advance(0);
  assert.equal(later.sent, true, "W1 the wait is used once");
}));

test("W2 without a usable Retry-After nothing changes", () => withClock(async (clock) => {
  for (const value of [undefined, "", "0", "-5", "soon", "1.5", "Fri, 25 Dec 2026 07:00:00 GMT", "1000000", "9999999999"]) {
    const f = fixture();
    await f.respond(429, value === undefined ? {} : { "retry-after": value });
    const message = await f.fail(BUSY);
    assert.equal(message.errorMessage, BUSY, `W2 ${value}`);
    const next = start(f);
    await clock.advance(0);
    assert.equal(next.sent, true, `W2 must send at once: ${value}`);
    assert.deepEqual(f.notes, []);
  }
}));

test("W3 the upper limit: 300 s is waited out, 301 s is named and final", () => withClock(async (clock) => {
  const f = fixture();
  await f.respond(429, { "retry-after": "300" });
  await f.fail(BUSY);
  const next = start(f);
  await clock.advance(299_999);
  assert.equal(next.sent, false, "W3 300 s is waited out");
  await clock.advance(1);
  assert.equal(next.sent, true);

  await f.respond(429, { "retry-after": "301" });
  const message = await f.fail(BUSY);
  assert.equal(message.errorMessage, "Vinci takes no more requests from this account for about 6 minutes.");
  assert.equal(retry.isRetryableAssistantError(message), false, "W3 must not be tried again");
  assert.equal(guidance.getVinciRecoveryGuidance(message.errorMessage).nextStep, "Wait until then, then type continue.");
  const after = start(f);
  await clock.advance(0);
  assert.equal(after.sent, true, "W3 what the customer sends next is not held");
}));

test("W4 Esc ends the wait", () => withClock(async (clock) => {
  const controller = new AbortController();
  const f = fixture({ signal: controller.signal });
  await f.respond(429, { "retry-after": "60" });
  await f.fail(BUSY);
  const next = start(f);
  await clock.advance(1000);
  assert.equal(next.sent, false, "W4 must be waiting first");
  controller.abort();
  await nextTurn();
  assert.equal(next.sent, true, "W4 must end at once");
  assert.equal(clock.timers.size, 0, "W4 leaves no timer");
}));

test("W5 an account limit sent as a 429 stays final and holds nothing", () => withClock(async (clock) => {
  for (const code of ["free_daily_cap", "insufficient_quota"]) {
    const f = fixture();
    await f.respond(429, { "retry-after": "120" });
    const message = await f.fail(`429: {"message":"Limit reached.","code":"${code}"}`);
    assert.equal(retry.isRetryableAssistantError(message), false, code);
    const next = start(f);
    await clock.advance(0);
    assert.equal(next.sent, true, `W5 ${code} must not delay the next request`);
  }
}));

test("W6 other providers, a success and a later failure without a reply don't inherit the wait", () => withClock(async (clock) => {
  const other = fixture({ provider: "openrouter" });
  await other.respond(429, { "retry-after": "60" });
  await other.fail(BUSY);
  let next = start(other);
  await clock.advance(0);
  assert.equal(next.sent, true, "W6 another provider is not held");

  const switched = fixture();
  await switched.respond(429, { "retry-after": "60" });
  await switched.fail(BUSY);
  switched.ctx.model = { provider: "openrouter", id: "auto" };
  next = start(switched);
  await clock.advance(0);
  assert.equal(next.sent, true, "W6 a switch to another provider is not held");
  switched.ctx.model = { provider: "vinci", id: "forte" };
  next = start(switched);
  await clock.advance(0);
  assert.equal(next.sent, true, "W6 the switch cleared the wait");

  const ok = fixture();
  await ok.respond(429, { "retry-after": "60" });
  await ok.fail(BUSY);
  await ok.respond(200);
  next = start(ok);
  await clock.advance(0);
  assert.equal(next.sent, true, "W6 a success clears the wait");

  const dropped = fixture();
  await dropped.respond(429, { "retry-after": "60" });
  await dropped.request(); // a new request forgets the header
  await dropped.fail("fetch failed");
  next = start(dropped);
  await clock.advance(0);
  assert.equal(next.sent, true, "W6 a dropped connection is not a 429");
}));

test("W7 without a screen it waits just the same and says every minute that it goes on", () => withClock(async (clock) => {
  const f = fixture({ hasUI: false });
  await f.respond(429, { "retry-after": "240" });
  await f.fail(BUSY);
  const next = start(f);
  for (const _ of [1, 2, 3]) await clock.advance(60_000);
  await clock.advance(59_999);
  assert.equal(next.sent, false, "W7 must not send before 240 s");
  await clock.advance(1);
  assert.equal(next.sent, true, "W7 must send at 240 s");
  assert.deepEqual(f.notes, [240, 180, 120, 60].map((left) => `Vinci is busy. Trying again in ${left} s.`));

  await f.respond(429, { "retry-after": "20" });
  await f.fail(BUSY);
  const short = start(f);
  await clock.advance(20_000);
  assert.equal(short.sent, true);
  assert.equal(f.notes.length, 5, "W7 a short wait is named once");
}));

test("W7b with a screen a long wait is named once", () => withClock(async (clock) => {
  const f = fixture();
  await f.respond(429, { "retry-after": "240" });
  await f.fail(BUSY);
  const next = start(f);
  await clock.advance(239_999);
  assert.equal(next.sent, false);
  await clock.advance(1);
  assert.equal(next.sent, true);
  assert.deepEqual(f.notes, ["Vinci is busy. Trying again in 240 s. Press Esc to stop."]);
}));

test("W8 no wait is ever named with a number the retry rule reads as a status", () => withClock(async () => {
  const says = async (seconds) => {
    const f = fixture();
    await f.respond(429, { "retry-after": String(seconds) });
    const message = await f.fail(BUSY);
    assert.equal(retry.isRetryableAssistantError(message), false, `W8 ${seconds} s must be final`);
    assert.equal(guidance.getVinciRecoveryGuidance(message.errorMessage).nextStep, "Wait until then, then type continue.");
    return message.errorMessage.match(/about (.*)\.$/)[1];
  };
  assert.equal(await says(25_740), "8 hours"); // 429 minutes
  assert.equal(await says(3600), "60 minutes");
  assert.equal(await says(3601), "2 hours");
  assert.equal(await says(999_999), "278 hours");
  for (const minutes of [500, 502, 503, 504, 524]) await says(minutes * 60);
}));

test("W9 a request without a signal, as /compact sends it, goes out at once and leaves the wait standing", () => withClock(async (clock) => {
  const f = fixture({ signal: null });
  await f.respond(429, { "retry-after": "280" });
  await f.fail(BUSY);
  const compact = start(f);
  await clock.advance(0);
  assert.equal(compact.sent, true, "W9 Esc could not end this wait, so there must be none");
  assert.deepEqual(f.notes, []);
  f.ctx.signal = new AbortController().signal;
  const next = start(f);
  await clock.advance(279_999);
  assert.equal(next.sent, false, "W9 the next request of a run still waits");
  await clock.advance(1);
  assert.equal(next.sent, true);
}));

test("E1 an unverified email gets one clean line with the address", async () => {
  for (const body of [VERIFY, '403: {"error":{"message":"x","code":"email_verification_required"}}']) {
    const f = fixture();
    await f.respond(403);
    const message = await f.fail(body);
    assert.equal(message.errorMessage, "Verify your email to use Vinci: https://vinci.getsimpledirect.com/onboarding");
    assert.equal(retry.isRetryableAssistantError(message), false, "E1 must not be tried again");
    assert.equal(
      guidance.getVinciRecoveryGuidance(message.errorMessage).nextStep,
      "Open that page, verify your email, then type continue.",
    );
  }
});

test("E2 only that code, on a 403 from Vinci", async () => {
  const cases = [
    ["vinci", 403, '403: {"message":"No access.","code":"forbidden"}'],
    ["vinci", 403, "403: the text mentions email_verification_required"],
    ["vinci", 400, VERIFY],
    ["openrouter", 403, VERIFY],
  ];
  for (const [name, status, body] of cases) {
    const f = fixture({ provider: name });
    await f.respond(status);
    assert.equal((await f.fail(body)).errorMessage, body, `E2 ${name} ${status}`);
  }
  assert.equal(
    guidance.getVinciRecoveryGuidance("403 forbidden").nextStep,
    "Check access to the requested account or resource before retrying.",
    "E2 the general 403 advice stays",
  );
});
