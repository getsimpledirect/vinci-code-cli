// OPS-164: a sign-in survives server errors and dropped connections, and confirms its key. Fully mocked: no
// sockets, real credentials, or wall-clock waits.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti/static";

const loader = createJiti(import.meta.url, { moduleCache: false, tryNative: false });
const provider = await loader.import(fileURLToPath(new URL("../extensions/vinci-provider.ts", import.meta.url)), {
  default: false,
});
let login;
provider.default({
  registerProvider(name, config) {
    if (name === "vinci") login = config.oauth.login;
  },
  on() {},
});

const PATHS = { "/api/device/code": "code", "/api/device/token": "poll", "/api/device/token/claim": "claim" };
const json = (body, status = 200, headers) => () => new Response(JSON.stringify(body), { status, headers });
const text = (body, status, headers) => () => new Response(body, { status, headers });
const drop = () => {
  throw new TypeError("fetch failed");
};
/** The headers arrive, then the connection breaks in the middle of the text. */
const broken = (status) => () =>
  new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode('{"err')), pull: (stream) => stream.error(new TypeError("terminated")) }), { status });
const code = json({ device_code: "dc", user_code: "uc", verification_uri: "https://example.invalid", interval: 5, expires_in: 60 });
const pending = json({ error: "authorization_pending" }, 400);
const key = json({ access_token: "test-key" });
const ok = json({ ok: true });
const RETRYING = "Vinci isn't answering right now. Still trying…";
const WAITING = "Waiting for you to authorize in the browser…";

const original = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, now: Date.now };

/** Each list answers its own address in order; the last answer repeats. */
async function signIn(answers, { cancelAt, cancelLate } = {}) {
  let now = 0;
  const calls = [];
  const progress = [];
  const waits = [];
  const abort = new AbortController();
  const left = { code: [code], claim: [ok], ...answers };
  for (const name of Object.keys(left)) left[name] = [...left[name]];
  Date.now = () => now;
  globalThis.setTimeout = (callback, ms) => {
    waits.push(ms);
    now += ms;
    queueMicrotask(callback);
    return 0;
  };
  globalThis.fetch = async (url, options) => {
    const name = PATHS[new URL(url).pathname];
    calls.push({ name, at: now, body: options.body && JSON.parse(options.body), auth: options.headers?.Authorization });
    assert.ok(calls.length < 200, "the sign-in never ends");
    if (cancelAt === name) abort.abort();
    if (options.signal?.aborted) throw options.signal.reason;
    const response = (left[name].length > 1 ? left[name].shift() : left[name][0])();
    if (cancelLate && name === "poll") abort.abort();
    return response;
  };
  let credentials;
  let error;
  try {
    credentials = await login({ onDeviceCode() {}, onProgress: (line) => progress.push(line), signal: abort.signal });
  } catch (caught) {
    error = caught.message;
  } finally {
    globalThis.fetch = original.fetch;
    globalThis.setTimeout = original.setTimeout;
    Date.now = original.now;
  }
  return { access: credentials?.access, error, progress, waits, calls, names: calls.map((call) => call.name).join(" ") };
}

const rows = {
  async "a server error while waiting does not end the sign-in"() {
    for (const failure of [text("<html>502</html>", 502), text("", 503), json({ error: "server_error" }, 500), text("", 408), drop, broken(400)]) {
      const result = await signIn({ poll: [pending, failure, failure, pending, key] });
      assert.equal(result.access, "test-key");
      assert.equal(result.names, "code poll poll poll poll poll claim");
      assert.deepEqual(result.progress, [WAITING, RETRYING], "one line for each state");
    }
  },
  async "a long pause asked for by a failing server is cut to 30 seconds"() {
    const result = await signIn({ poll: [text("", 503, { "Retry-After": "300" }), key] });
    assert.equal(result.access, "test-key");
    assert.deepEqual(result.waits, [5000, 30_000]);
  },
  async "a server that never answers ends the sign-in when the code runs out, and says why"() {
    const result = await signIn({ poll: [drop] });
    assert.match(result.error, /Couldn't reach Vinci to finish signing in/);
    assert.ok(result.calls.at(-1).at <= 65_000);
  },
  async "an answer that is final still ends the sign-in at once"() {
    for (const [answer, message] of [
      [json({ error: "expired_token" }, 400), /pairing expired/],
      [json({ error: "access_denied", error_description: "This account is unavailable." }, 400), /account is unavailable/],
      [json({ error: "too_many_keys", error_description: "You have too many active keys." }, 400), /too many active keys/],
      [text("no", 403), /Pairing failed/],
    ]) {
      const result = await signIn({ poll: [answer] });
      assert.match(result.error, message);
      assert.equal(result.names, "code poll");
    }
  },
  async "starting is tried three times, and a refusal is not tried again"() {
    const recovered = await signIn({ code: [broken(200), drop, code], poll: [key] });
    assert.equal(recovered.access, "test-key");
    const down = await signIn({ code: [text("", 503)], poll: [key] });
    assert.match(down.error, /Couldn't reach Vinci to start signing in/);
    assert.equal(down.names, "code code code");
    const refused = await signIn({ code: [text("", 429)], poll: [key] });
    assert.match(refused.error, /Couldn't start pairing \(429\)/);
    assert.equal(refused.names, "code");
  },
  async "every check asks for a key that lapses, and the key is confirmed with itself"() {
    const result = await signIn({ poll: [pending, key] });
    for (const call of result.calls.filter((call) => call.name === "poll")) assert.deepEqual(call.body, { device_code: "dc", claim: true });
    assert.equal(result.calls.at(-1).name, "claim");
    assert.equal(result.calls.at(-1).auth, "Bearer test-key");
  },
  async "a failed confirmation is tried again with the same key"() {
    const result = await signIn({ poll: [key], claim: [text("", 503, { "Retry-After": "5" }), broken(200), text("", 429), ok] });
    assert.equal(result.access, "test-key");
    assert.equal(result.names, "code poll claim claim claim claim");
  },
  async "a key that can't be confirmed is not used"() {
    const refused = await signIn({ poll: [key], claim: [text("Unauthorized", 401)] });
    assert.match(refused.error, /couldn't confirm the sign-in/);
    assert.equal(refused.access, undefined);
    assert.equal(refused.names, "code poll claim");
    const down = await signIn({ poll: [key], claim: [drop] });
    assert.match(down.error, /couldn't confirm the sign-in/);
    assert.ok(down.calls.at(-1).at < 10 * 60_000 - 60_000, "stops well before the key lapses");
  },
  async "a server without the confirmation step still signs in"() {
    const result = await signIn({ poll: [key], claim: [text("Not found", 404)] });
    assert.equal(result.access, "test-key");
  },
  async "cancelling while a reply is being read is a cancel, not a failure"() {
    const result = await signIn({ poll: [broken(400)] }, { cancelLate: true });
    assert.equal(result.error, "Sign-in cancelled.");
    assert.equal(result.names, "code poll");
  },
  async "cancelling ends it during a check and during the confirmation"() {
    for (const cancelAt of ["code", "poll", "claim"]) {
      const result = await signIn({ poll: [key] }, { cancelAt });
      assert.equal(result.error, "Sign-in cancelled.");
      assert.equal(result.calls.at(-1).name, cancelAt);
      assert.ok(!result.progress.includes(RETRYING));
    }
  },
};

let failed = 0;
for (const [name, row] of Object.entries(rows)) {
  try {
    await row();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed++;
    console.log(`not ok - ${name}\n  ${error.message.split("\n").slice(0, 6).join("\n  ")}`);
  }
}
if (failed) process.exit(1);
