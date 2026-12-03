// Regression checks for #186, #270, and #272: HTTP status codes in error text match only as
// standalone numbers, not inside timestamps, decimals, longer digit runs, letters, or hyphenated ids.
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti/static";

const here = dirname(fileURLToPath(import.meta.url));
const loader = createJiti(import.meta.url, { moduleCache: false, fsCache: false, tryNative: false });
const { classifyVinciModelError } = await loader.import(
  resolve(here, "../extensions/vinci-model-provenance.ts"),
  { default: false },
);

const withStatus = (status, message = "upstream error") =>
  Object.assign(new Error(message), { status });

test("classifyVinciModelError prioritizes structured status fields", () => {
  for (const status of [401, 402, 403, 429]) {
    assert.equal(classifyVinciModelError(withStatus(status, "12:00:00.503")), "account", `status ${status}`);
  }
  for (const status of [404, 410]) {
    assert.equal(classifyVinciModelError(withStatus(status, "12:00:00.503")), "unavailable", `status ${status}`);
  }
  for (const status of [408, 425, 500, 502, 503, 504, 524]) {
    assert.equal(classifyVinciModelError(withStatus(status, "ok")), "transient", `status ${status}`);
  }
});

test("classifyVinciModelError classifies standalone HTTP status codes in text", () => {
  for (const [message, expected] of [
    ["HTTP 401 Unauthorized", "account"],
    ["HTTP 402 Payment Required", "account"],
    ["HTTP 403", "account"],
    ["HTTP 429", "account"],
    ["HTTP_429", "account"],
    ["429 - Too Many Requests", "account"],
    ["status: 404", "unavailable"],
    ["HTTP 410 Gone", "unavailable"],
    ["HTTP 408", "transient"],
    ["HTTP 425", "transient"],
    ["Error: 500", "transient"],
    ["502", "transient"],
    ["HTTP_503", "transient"],
    ["upstream returned 503.", "transient"],
    ["gateway 504 response", "transient"],
    ["cloudflare 524 status", "transient"],
  ]) {
    assert.equal(classifyVinciModelError(new Error(message)), expected, message);
  }
});

test("classifyVinciModelError ignores status digits inside decimals, ids, timestamps, units, and hyphenated tokens (#186, #270, #272)", () => {
  for (const message of [
    "timestamp 12:00:00.503 failed",
    "duration 0.429 s",
    "id 1429 failed",
    "id 1404 failed",
    "id 1503 failed",
    "latency 404.5 s",
    "latency 503.5 s",
    "took 503ms",
    "code 404x",
    "code 429x",
    "request req-404-abc failed",
    "request req-429-abc failed",
    "request req-503-abc failed",
    "trace trace-500-xyz failed",
    "abc-404",
    "404-abc",
  ]) {
    assert.equal(classifyVinciModelError(new Error(message)), "fatal", `expected fatal for ${JSON.stringify(message)}`);
  }
});
