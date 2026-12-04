// A focused check that passed while the required check stayed failed (or was not rerun after a
// change) is partial evidence. The receipt names the required check in a "Partially verified" line
// and the plan widget does not say "Plan complete". Drives the real receipt and todo extensions and
// the real verification state with scripted events; no model, no executed tools.
// Uses only APIs that exist before the change, so the same file runs against the old code too.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti/static";

const here = dirname(fileURLToPath(import.meta.url));
const loader = createJiti(import.meta.url, { moduleCache: false, tryNative: false, fsCache: false });
const receipt = await loader.import(resolve(here, "../extensions/vinci-receipt.ts"), { default: false });
const todo = await loader.import(resolve(here, "../extensions/vinci-todo.ts"), { default: false });
const state = await loader.import(resolve(here, "../extensions/lib/verification-state.ts"), { default: false });
const taskOutcome = await loader.import(resolve(here, "../extensions/lib/task-outcome.ts"), { default: false });
const hardStop = await loader.import(resolve(here, "../extensions/lib/hard-stop.ts"), { default: false });

const REQUIRED = "npm test";
const FOCUSED = "npm test -- money.test.js";
const PARTIAL = /Partially verified/;
const theme = {
  fg(_name, text) {
    return text;
  },
  bold(text) {
    return text;
  },
};
const usage = (input, output, cost) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: input + output,
  cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});
const messages = [
  {
    role: "assistant",
    provider: "vinci",
    model: "vinci-fort",
    responseId: "partial-1",
    stopReason: "toolUse",
    timestamp: 1,
    usage: usage(100, 10, 0.01),
    content: [{ type: "toolCall", id: "edit-1", name: "edit", arguments: { path: "src/auth.ts" } }],
  },
  {
    role: "toolResult",
    toolCallId: "edit-1",
    toolName: "edit",
    content: [{ type: "text", text: "Applied changes" }],
    isError: false,
    timestamp: 2,
  },
  {
    role: "assistant",
    provider: "vinci",
    model: "vinci-fort",
    responseId: "partial-2",
    stopReason: "stop",
    timestamp: 3,
    usage: usage(50, 5, 0.02),
    content: [{ type: "text", text: "The requested change is in place." }],
  },
];

// One session: the receipt and todo extensions on one host, a scratch project with the edited file.
function fixture(id) {
  const handlers = {};
  const tools = new Map();
  const widgets = new Map();
  const branch = [];
  const cwd = mkdtempSync(resolve(tmpdir(), "vinci-partial-label-"));
  mkdirSync(resolve(cwd, "src"), { recursive: true });
  writeFileSync(resolve(cwd, "src/auth.ts"), "export const auth = true;\n");
  const pi = {
    on(name, handler) {
      (handlers[name] ??= []).push(handler);
    },
    appendEntry(customType, data) {
      branch.push({ type: "custom", customType, data });
    },
    registerCommand() {},
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    sendMessage() {},
  };
  receipt.default(pi);
  todo.default(pi, async () => null);
  const context = {
    hasUI: true,
    cwd,
    hasPendingMessages() {
      return false;
    },
    sessionManager: {
      getBranch() {
        return [...branch];
      },
      getSessionId() {
        return `task-partial-${id}`;
      },
    },
    ui: {
      get theme() {
        return theme;
      },
      async select() {
        return undefined;
      },
      async confirm() {
        return false;
      },
      async input() {
        return undefined;
      },
      setWidget(name, content) {
        widgets.set(name, content);
      },
      notify() {},
    },
  };
  const emit = async (name, event) => {
    for (const handler of handlers[name] ?? []) await handler(event, context);
  };
  return {
    branch,
    emit,
    async receipt() {
      widgets.delete("vinci-receipt");
      await emit("agent_end", { type: "agent_end", messages });
      return this.shownReceipt();
    },
    shownReceipt() {
      const widget = widgets.get("vinci-receipt");
      assert.equal(typeof widget, "function", `${id}: the receipt widget is shown`);
      return widget({}, theme).render(140).join("\n");
    },
    async plan(titles) {
      await tools.get("todo").execute(
        `plan-${id}`,
        { steps: titles.map((title) => ({ title, status: "done" })) },
        undefined,
        undefined,
        context,
      );
      const widget = widgets.get("vinci-plan");
      assert.equal(typeof widget, "function", `${id}: the plan widget is shown`);
      return widget(null, theme).render(120).join("\n");
    },
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function head(text) {
  return text.split("\n").slice(0, 3).join(" | ");
}

// The required check fails, optionally the code changes, and a narrower check passes: the locked-pass path.
// Returns the plain-failure snapshot (before the narrower pass) and the locked snapshot (after it).
function lockedPass(id, { editBeforePass = false } = {}) {
  state.resetVinciVerificationState();
  taskOutcome.setVinciTaskOutcome(undefined);
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  const plainFailure = clone(state.getVinciVerificationState());
  if (editBeforePass) state.recordVinciMutation();
  state.recordVinciVerification(FOCUSED, true, "3 tests passed");
  const locked = clone(state.getVinciVerificationState());
  assert.equal(locked.status, "failed", `${id}: precondition, the required check still fails`);
  assert.equal(locked.requiredCommand, REQUIRED, `${id}: precondition, the required check is ${REQUIRED}`);
  assert.match(locked.summary, /required failing check is still unresolved/, `${id}: precondition, the locked-pass path was reached`);
  return { plainFailure, locked };
}

// What an outcome built now would carry as the narrower passing check, for a given state.
function passedFor(verification) {
  return taskOutcome.buildVinciTaskOutcome({
    taskId: "task-partial-memo",
    messages: [],
    changedFiles: ["src/auth.ts"],
    verification,
  }).requiredCheck?.passed;
}

test("V1: a narrower pass beside a failed required check is labeled partially verified", async () => {
  const f = fixture("V1");
  lockedPass("V1");
  const shown = await f.receipt();
  assert.ok(
    shown.includes("Partially verified: required check `npm test` failed"),
    `V1: the receipt names the failed required check (got: ${head(shown)})`,
  );
});

test("V1b: the plan widget does not say Plan complete after a partial verification", async () => {
  const f = fixture("V1b");
  lockedPass("V1b");
  await f.receipt();
  const plan = await f.plan(["Fix the rounding", "Run the focused test"]);
  assert.ok(!plan.includes("Plan complete"), `V1b: the plan widget does not claim completion (got: ${plan})`);
  assert.ok(plan.includes("Plan steps done — partially verified"), `V1b: the plan widget says partially verified (got: ${plan})`);
});

test("V3: a fully verified task keeps Done and Plan complete", async () => {
  const f = fixture("V3");
  state.resetVinciVerificationState();
  taskOutcome.setVinciTaskOutcome(undefined);
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, true, "18 tests passed", false, "behavioral", REQUIRED);
  const shown = await f.receipt();
  assert.ok(shown.includes("✓ Done"), `V3: the receipt says Done (got: ${head(shown)})`);
  assert.doesNotMatch(shown, PARTIAL, "V3: no partial line on a fully verified task");
  const plan = await f.plan(["Fix the rounding", "Run the tests"]);
  assert.ok(plan.includes("✓ Plan complete"), `V3: the plan widget says Plan complete (got: ${plan})`);
});

test("V4: a plain failure with no narrower pass has no partial line", async () => {
  const f = fixture("V4");
  state.resetVinciVerificationState();
  taskOutcome.setVinciTaskOutcome(undefined);
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  const shown = await f.receipt();
  assert.doesNotMatch(shown, PARTIAL, `V4: no partial line without a narrower pass (got: ${head(shown)})`);
});

test("W4: a narrower pass then an edit says the required check was not run", async () => {
  const f = fixture("W4");
  lockedPass("W4");
  // A code change after the narrower pass: the state goes stale, the narrower pass is still remembered.
  state.recordVinciMutation();
  assert.equal(state.getVinciVerificationState().status, "stale", "W4: the edit made the state stale");
  const shown = await f.receipt();
  assert.ok(
    shown.includes("Partially verified: required check `npm test` not run"),
    `W4: the receipt says the required check was not run (got: ${head(shown)})`,
  );
});

test("V4b: a plain failure with no narrower pass keeps the plan widget wording", async () => {
  const f = fixture("V4b");
  state.resetVinciVerificationState();
  taskOutcome.setVinciTaskOutcome(undefined);
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  await f.receipt();
  const plan = await f.plan(["Fix the rounding", "Run the focused test"]);
  assert.ok(plan.includes("✓ Plan complete"), `V4b: the plan widget is unchanged without a narrower pass (got: ${plan})`);
});

test("W2a: a historical outcome without requiredCheck restores and renders as before", async () => {
  state.resetVinciVerificationState();
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  const built = taskOutcome.buildVinciTaskOutcome({
    taskId: "task-partial-W2a",
    messages,
    changedFiles: ["src/auth.ts"],
    verification: state.getVinciVerificationState(),
  });
  const { requiredCheck: _dropped, ...historical } = clone(built);
  const withCheck = { ...historical, requiredCheck: { command: REQUIRED, status: "failed", passed: FOCUSED } };
  assert.equal(taskOutcome.isVinciTaskOutcome(historical), true, "W2a: the historical record is accepted");
  const restore = async (record, id) => {
    const f = fixture(id);
    f.branch.push({ type: "custom", customType: taskOutcome.VINCI_TASK_OUTCOME_ENTRY, data: record });
    await f.emit("session_start", { type: "session_start", reason: "resume" });
    return f.shownReceipt();
  };
  const restoredHistorical = await restore(historical, "W2a-historical");
  const restoredWithCheck = await restore(withCheck, "W2a-with-check");
  assert.doesNotMatch(restoredHistorical, PARTIAL, `W2a: no partial line on a historical record (got: ${head(restoredHistorical)})`);
  // Positive control: the same restore path does show the line when the record carries it.
  assert.ok(
    restoredWithCheck.includes("Partially verified: required check `npm test` failed"),
    `W2a: the restored record with requiredCheck shows the partial line (got: ${head(restoredWithCheck)})`,
  );
  assert.equal(
    restoredHistorical,
    restoredWithCheck.split("\n").filter((line) => !PARTIAL.test(line)).join("\n"),
    "W2a: apart from the partial line, the historical record renders byte-identically",
  );
});

test("W2b: a malformed requiredCheck rejects the record and restore skips it", async () => {
  state.resetVinciVerificationState();
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  const base = clone(taskOutcome.buildVinciTaskOutcome({
    taskId: "task-partial-W2b",
    messages,
    changedFiles: ["src/auth.ts"],
    verification: state.getVinciVerificationState(),
  }));
  delete base.requiredCheck;
  const wrongType = { ...base, requiredCheck: REQUIRED };
  const unknownStatus = { ...base, requiredCheck: { command: REQUIRED, status: "passed", passed: FOCUSED } };
  const emptyCommand = { ...base, requiredCheck: { command: "", status: "failed", passed: FOCUSED } };
  assert.equal(taskOutcome.isVinciTaskOutcome(wrongType), false, "W2b: a non-object requiredCheck is rejected");
  assert.equal(taskOutcome.isVinciTaskOutcome(unknownStatus), false, "W2b: an unknown requiredCheck status is rejected");
  assert.equal(taskOutcome.isVinciTaskOutcome(emptyCommand), false, "W2b: an empty requiredCheck command is rejected");
  const f = fixture("W2b");
  f.branch.push({ type: "custom", customType: taskOutcome.VINCI_TASK_OUTCOME_ENTRY, data: { ...base, taskId: "older-valid" } });
  f.branch.push({ type: "custom", customType: taskOutcome.VINCI_TASK_OUTCOME_ENTRY, data: { ...unknownStatus, taskId: "newer-malformed" } });
  await f.emit("session_start", { type: "session_start", reason: "resume" });
  assert.equal(taskOutcome.getVinciTaskOutcome()?.taskId, "older-valid", "W2b: restore skips the malformed newer record");
});

test("W3: a fresh required failure after a locked pass carries no earlier pass", async () => {
  const f = fixture("W3");
  lockedPass("W3");
  // A higher-class failure passes the lock and records a NEW required check.
  state.recordVinciVerification("npm run e2e", false, "2 tests failed", false, "behavioral");
  assert.equal(state.getVinciVerificationState().requiredCommand, "npm run e2e", "W3: precondition, a new required check");
  state.recordVinciMutation();
  const shown = await f.receipt();
  assert.doesNotMatch(shown, PARTIAL, `W3: the new required check names no earlier pass (got: ${head(shown)})`);
});

test("W3b: restoring a snapshot forgets the locked pass", async () => {
  const { plainFailure } = lockedPass("W3b");
  state.restoreVinciVerificationState(plainFailure);
  assert.equal(state.getVinciVerificationState().requiredCommand, REQUIRED, "W3b: precondition, the restored failure is required");
  assert.equal(passedFor(state.getVinciVerificationState()), undefined, "W3b: no narrower pass survives a restore");
});

test("W3c: hydrating a snapshot forgets the locked pass", async () => {
  const { plainFailure } = lockedPass("W3c");
  state.hydrateVinciVerificationState(plainFailure);
  assert.equal(state.getVinciVerificationState().requiredCommand, REQUIRED, "W3c: precondition, the hydrated failure is required");
  assert.equal(passedFor(state.getVinciVerificationState()), undefined, "W3c: no narrower pass survives a hydrate");
});

test("W3d: a reset forgets the locked pass", async () => {
  const { locked } = lockedPass("W3d");
  state.resetVinciVerificationState();
  assert.equal(passedFor(locked), undefined, "W3d: no narrower pass survives a reset");
});

test("W3e: a failed project change forgets the locked pass", async () => {
  const { locked } = lockedPass("W3e");
  state.recordVinciMutationFailure("The edit did not apply.");
  assert.equal(state.getVinciVerificationState().requiredCommand, "", "W3e: precondition, the required check is cleared");
  assert.equal(passedFor(locked), undefined, "W3e: no narrower pass survives a failed change");
});

test("W3f: a terminal-unverifiable state forgets the locked pass", async () => {
  const { locked } = lockedPass("W3f");
  state.recordVinciTerminalUnverifiable();
  assert.equal(state.getVinciVerificationState().variant, "terminal-unverifiable", "W3f: precondition, terminal state");
  assert.equal(passedFor(locked), undefined, "W3f: no narrower pass survives the terminal state");
  state.recordVinciVerification(state.getVinciVerificationState().command, true, "4 tests passed");
  assert.equal(state.getVinciVerificationState().variant, "normal", "W3f: precondition, the exact rerun leaves the terminal state");
  assert.equal(passedFor(locked), undefined, "W3f: no narrower pass after leaving the terminal state");
});

test("W3h: a zero-collection attempt forgets the locked pass", async () => {
  const { locked } = lockedPass("W3h");
  state.recordVinciMutation();
  state.recordVinciVerification("pytest -q", false, "", false, "behavioral", "pytest -q", true, undefined, true);
  assert.equal(state.getVinciVerificationState().requiredCommand, "", "W3h: precondition, the zero-collection record cleared the required check");
  assert.equal(passedFor(locked), undefined, "W3h: no narrower pass survives a zero-collection record");
});

test("W3i: passing the required check forgets the locked pass", async () => {
  const { locked } = lockedPass("W3i");
  state.recordVinciVerification(REQUIRED, true, "4 tests passed");
  assert.equal(state.getVinciVerificationState().requiredCommand, "", "W3i: precondition, the required check passed");
  assert.equal(passedFor(locked), undefined, "W3i: no narrower pass survives the required pass");
});

test("W3j: a narrower failure after a locked pass forgets the pass", async () => {
  const f = fixture("W3j");
  lockedPass("W3j");
  // The same narrower check now FAILS while the required check is still failed: the `!passed` path.
  state.recordVinciVerification(FOCUSED, false, "1 test failed");
  const after = clone(state.getVinciVerificationState());
  assert.equal(after.status, "failed", "W3j: precondition, the required check still fails");
  assert.equal(after.requiredCommand, REQUIRED, `W3j: precondition, the required check is ${REQUIRED}`);
  assert.equal(state.getVinciLockedPassCommand(), "", "W3j: raw memo cleared on narrower failure");
  assert.equal(passedFor(after), undefined, "W3j: no narrower pass survives a narrower failure");
  const shown = await f.receipt();
  assert.doesNotMatch(shown, PARTIAL, `W3j: no partial line after the narrower failure (got: ${head(shown)})`);
});

test("X1: the locked pass adds no key to the persisted verification state", async () => {
  const { plainFailure, locked } = lockedPass("X1");
  const persisted = JSON.parse(JSON.stringify(state.getVinciVerificationState()));
  const parsed = state.parseVinciVerificationState(persisted);
  assert.notEqual(parsed, undefined, "X1: the persisted state is accepted");
  assert.deepEqual(Object.keys(parsed).sort(), Object.keys(locked).sort(), "X1: re-parse keeps the same keys");
  assert.deepEqual(Object.keys(locked).sort(), Object.keys(plainFailure).sort(), "X1: the locked pass adds no key");
  assert.ok(!JSON.stringify(persisted).includes("money.test.js"), "X1: the narrower check is not persisted");
});

test("F1-freshness: edit-then-pass says not run, errored exact rerun resets to failed, evidence gap stays failed", async () => {
  // (a) Edit after required failure, then narrower pass -> status "failed" in store, yet required check was NOT run on edited tree.
  const f1 = fixture("F1a");
  lockedPass("F1a", { editBeforePass: true });
  assert.equal(state.getVinciVerificationState().status, "failed", "F1a: store keeps failed lock");
  assert.equal(state.getVinciRequiredCheckStatus(), "stale", "F1a: freshness says stale (not run on edited tree)");
  const editThenPass = await f1.receipt();
  assert.ok(
    editThenPass.includes("Partially verified: required check `npm test` not run"),
    `F1a: edit-then-pass receipt says not run (got: ${head(editThenPass)})`,
  );
  const builtEditThenPass = taskOutcome.getVinciTaskOutcome();
  assert.equal(builtEditThenPass?.verificationStatus, "failed", "F1a: outcome keeps verificationStatus failed");
  assert.equal(builtEditThenPass?.requiredCheck?.status, "stale", "F1a: requiredCheck records stale freshness");
  assert.equal(taskOutcome.isVinciTaskOutcome(clone(builtEditThenPass)), true, "F1a: edit-then-pass outcome restores cleanly");

  // (b) Exact rerun fails again on the edited tree -> clears prior pass and restores failed freshness on current revision.
  const f2 = fixture("F1b");
  lockedPass("F1b", { editBeforePass: true });
  state.recordVinciVerification(REQUIRED, false, "still 1 test failed");
  assert.equal(state.getVinciLockedPassCommand(), "", "F1b: exact rerun clears earlier narrower pass");
  assert.equal(state.getVinciRequiredCheckStatus(), "failed", "F1b: exact rerun marks required check fresh on current revision");
  assert.doesNotMatch(await f2.receipt(), PARTIAL, "F1b: no partial line immediately after errored exact rerun");
  state.recordVinciVerification(FOCUSED, true, "3 tests passed");
  const afterRerunPass = await f2.receipt();
  assert.ok(
    afterRerunPass.includes("Partially verified: required check `npm test` failed"),
    `F1b: narrower pass after errored exact rerun says failed (got: ${head(afterRerunPass)})`,
  );

  // (c) Evidence gap without an edit turns status to stale while required check did run on current revision -> still "failed".
  const f3 = fixture("F1c");
  lockedPass("F1c", { editBeforePass: false });
  state.recordVinciEvidenceGap("Inspection of git diff is still required.");
  assert.equal(state.getVinciVerificationState().status, "stale", "F1c: evidence gap sets state status stale");
  assert.equal(state.getVinciRequiredCheckStatus(), "failed", "F1c: freshness remains failed because no edit occurred");
  const gapReceipt = await f3.receipt();
  assert.ok(
    gapReceipt.includes("Partially verified: required check `npm test` failed"),
    `F1c: evidence gap without edit keeps failed wording (got: ${head(gapReceipt)})`,
  );
  const builtGap = taskOutcome.getVinciTaskOutcome();
  assert.equal(builtGap?.verificationStatus, "stale", "F1c: outcome records stale verificationStatus");
  assert.equal(builtGap?.requiredCheck?.status, "failed", "F1c: outcome keeps failed requiredCheck status");
  assert.equal(taskOutcome.isVinciTaskOutcome(clone(builtGap)), true, "F1c: evidence-gap outcome restores cleanly");
});

test("F3-widget-timing: all-done plan widget shows partially verified during the turn before receipt", async () => {
  const f = fixture("F3");
  state.resetVinciVerificationState();
  await f.emit("agent_start", { type: "agent_start" });
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  state.recordVinciVerification(FOCUSED, true, "3 tests passed");
  assert.equal(taskOutcome.getVinciTaskOutcome(), undefined, "F3: precondition, task outcome cleared during turn");
  const inTurnPlan = await f.plan(["Fix the rounding", "Run the focused test"]);
  assert.ok(!inTurnPlan.includes("Plan complete"), `F3: during turn plan widget does not say Plan complete (got: ${inTurnPlan})`);
  assert.ok(
    inTurnPlan.includes("Plan steps done — partially verified"),
    `F3: during turn plan widget says partially verified (got: ${inTurnPlan})`,
  );
  // Plain failure without narrower pass still shows Plan complete during the turn.
  const fPlain = fixture("F3-plain");
  state.resetVinciVerificationState();
  await fPlain.emit("agent_start", { type: "agent_start" });
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  const plainPlan = await fPlain.plan(["Fix the rounding", "Run tests"]);
  assert.ok(plainPlan.includes("✓ Plan complete"), `F3-plain: plain failure still renders Plan complete during turn (got: ${plainPlan})`);
});

test("F5-memo-binding: unrelated or historical snapshots do not gain live locked pass", async () => {
  const { plainFailure, locked } = lockedPass("F5");
  assert.equal(passedFor(locked), FOCUSED, "F5: matching live snapshot receives its narrower pass");
  assert.equal(passedFor(plainFailure), undefined, "F5: pre-pass failure snapshot does not gain live pass");
  const otherCommand = { ...locked, requiredCommand: "pytest -q", requiredCommandKey: "pytest -q", command: "pytest -q", commandKey: "pytest -q" };
  const otherCwd = { ...locked, commandCwd: "/elsewhere/project" };
  const otherRevision = { ...locked, mutationRevision: locked.mutationRevision + 1 };
  const otherClass = { ...locked, checkClass: "build" };
  for (const [label, candidate] of [
    ["otherCommand", otherCommand],
    ["otherCwd", otherCwd],
    ["otherRevision", otherRevision],
    ["otherClass", otherClass],
  ]) {
    assert.equal(passedFor(candidate), undefined, `F5: ${label} snapshot cannot gain live memo`);
  }
});

test("F6-remote-precedence: applicable VERIFIED_PASS omits partial line and keeps Plan complete; staled/hardStop keeps partial", async () => {
  const f = fixture("F6");
  lockedPass("F6");
  assert.equal(
    state.recordRemoteAcceptanceVerdict({
      status: "VERIFIED_PASS",
      summary: "Remote acceptance verification passed.",
      snapshotDigest: "sha256:partial-f6",
      jobId: "job-f6",
    }),
    true,
  );
  const shown = await f.receipt();
  assert.ok(shown.includes("✓ Done"), `F6: receipt renders Done (got: ${head(shown)})`);
  assert.doesNotMatch(shown, PARTIAL, `F6: partial line is omitted under Done (got: ${head(shown)})`);
  assert.equal(taskOutcome.getVinciTaskOutcome()?.requiredCheck, undefined, "F6: DONE outcome does not carry requiredCheck");
  const plan = await f.plan(["Fix the rounding", "Run the focused test"]);
  assert.ok(plan.includes("✓ Plan complete"), `F6: plan widget says Plan complete under remote VERIFIED_PASS (got: ${plan})`);

  // Persisted BLOCKED outcome restored alongside a live current remote VERIFIED_PASS also suppresses partial line.
  const fRestore = fixture("F6-restore");
  lockedPass("F6-restore");
  const blockedBuilt = taskOutcome.buildVinciTaskOutcome({
    taskId: "task-partial-F6-restore",
    messages,
    changedFiles: ["src/auth.ts"],
    verification: state.getVinciVerificationState(),
  });
  assert.ok(blockedBuilt.requiredCheck?.passed, "F6-restore: precondition, built outcome carries requiredCheck");
  assert.equal(
    state.recordRemoteAcceptanceVerdict({
      status: "VERIFIED_PASS",
      summary: "Remote acceptance passed after local run.",
      snapshotDigest: "sha256:partial-f6-restore",
      jobId: "job-f6-restore",
    }),
    true,
  );
  fRestore.branch.push({ type: "custom", customType: taskOutcome.VINCI_TASK_OUTCOME_ENTRY, data: blockedBuilt });
  await fRestore.emit("session_start", { type: "session_start", reason: "resume" });
  const restoredShown = fRestore.shownReceipt();
  assert.ok(restoredShown.includes("✓ Done"), `F6-restore: restored receipt overridden to Done (got: ${head(restoredShown)})`);
  assert.doesNotMatch(restoredShown, PARTIAL, `F6-restore: partial line suppressed under Done (got: ${head(restoredShown)})`);

  // Staled VERIFIED_PASS leaves local failure authoritative and preserves the partial line.
  const fStaled = fixture("F6-staled");
  state.resetVinciVerificationState();
  state.recordRemoteAcceptanceVerdict({
    status: "VERIFIED_PASS",
    summary: "Old remote pass.",
    snapshotDigest: "sha256:partial-f6-staled",
    jobId: "job-f6-staled",
  });
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  state.recordVinciVerification(FOCUSED, true, "3 tests passed");
  const staledShown = await fStaled.receipt();
  assert.ok(staledShown.includes("Stopped — needs you"), `F6-staled: local failure stays authoritative (got: ${head(staledShown)})`);
  assert.ok(staledShown.includes("Partially verified: required check `npm test` failed"), `F6-staled: partial line kept (got: ${head(staledShown)})`);

  // Hard stop overrides remote VERIFIED_PASS -> BLOCKED keeps partial line.
  const fHard = fixture("F6-hard");
  lockedPass("F6-hard");
  state.recordRemoteAcceptanceVerdict({
    status: "VERIFIED_PASS",
    summary: "Remote pass cannot clear hard stop.",
    snapshotDigest: "sha256:partial-f6-hard",
    jobId: "job-f6-hard",
  });
  hardStop.recordVinciHardStop("task-partial-F6-hard", "latch", "Stopped after repeated no-progress attempts.");
  try {
    const hardShown = await fHard.receipt();
    assert.ok(hardShown.includes("Stopped — needs you"), `F6-hard: hardStop stays BLOCKED (got: ${head(hardShown)})`);
    assert.ok(hardShown.includes("Partially verified: required check `npm test` failed"), `F6-hard: partial line kept on hardStop BLOCKED (got: ${head(hardShown)})`);
    const hardPlan = await fHard.plan(["Fix", "Verify"]);
    assert.ok(hardPlan.includes("Plan steps done — partially verified"), `F6-hard: plan keeps partial under hardStop (got: ${hardPlan})`);
  } finally {
    hardStop.clearVinciHardStop("task-partial-F6-hard");
  }
});

test("F7-restore-validation: rejects blank/untrimmed/mismatched requiredCheck and accepts valid stale/missing-pass/historical", async () => {
  state.resetVinciVerificationState();
  state.recordVinciMutation();
  state.recordVinciVerification(REQUIRED, false, "1 test failed");
  const baseBlocked = clone(taskOutcome.buildVinciTaskOutcome({
    taskId: "task-partial-F7",
    messages,
    changedFiles: ["src/auth.ts"],
    verification: state.getVinciVerificationState(),
  }));
  delete baseBlocked.requiredCheck;
  const baseStale = { ...baseBlocked, state: "DONE_UNVERIFIED", verificationStatus: "stale" };
  const baseDone = { ...baseBlocked, state: "DONE" };
  const basePassedStatus = { ...baseBlocked, verificationStatus: "passed" };
  const baseNoneStatus = { ...baseBlocked, verificationStatus: "none" };

  // Rejected cases
  for (const [label, bad] of [
    ["array", { ...baseBlocked, requiredCheck: [] }],
    ["whitespaceCommand", { ...baseBlocked, requiredCheck: { command: "   ", status: "failed", passed: FOCUSED } }],
    ["untrimmedCommand", { ...baseBlocked, requiredCheck: { command: ` ${REQUIRED}`, status: "failed", passed: FOCUSED } }],
    ["blankPassed", { ...baseBlocked, requiredCheck: { command: REQUIRED, status: "failed", passed: "" } }],
    ["whitespacePassed", { ...baseBlocked, requiredCheck: { command: REQUIRED, status: "failed", passed: "   " } }],
    ["untrimmedPassed", { ...baseBlocked, requiredCheck: { command: REQUIRED, status: "failed", passed: `${FOCUSED} ` } }],
    ["wrongTypePassed", { ...baseBlocked, requiredCheck: { command: REQUIRED, status: "failed", passed: 42 } }],
    ["doneWithRequiredCheck", { ...baseDone, requiredCheck: { command: REQUIRED, status: "failed", passed: FOCUSED } }],
    ["doneWithWhitespacePassed", { ...baseDone, requiredCheck: { command: REQUIRED, status: "failed", passed: " " } }],
    ["passedVerificationStatus", { ...basePassedStatus, requiredCheck: { command: REQUIRED, status: "failed", passed: FOCUSED } }],
    ["noneVerificationStatus", { ...baseNoneStatus, requiredCheck: { command: REQUIRED, status: "stale", passed: FOCUSED } }],
  ]) {
    assert.equal(taskOutcome.isVinciTaskOutcome(bad), false, `F7 reject: ${label}`);
  }

  // Accepted cases
  const noPassedField = { ...baseBlocked, requiredCheck: { command: REQUIRED, status: "failed" } };
  const validStale = { ...baseStale, requiredCheck: { command: REQUIRED, status: "stale", passed: FOCUSED } };
  const validEditThenPass = { ...baseBlocked, requiredCheck: { command: REQUIRED, status: "stale", passed: FOCUSED } };
  const validGapStale = { ...baseStale, requiredCheck: { command: REQUIRED, status: "failed", passed: FOCUSED } };
  const historical = { ...baseDone, verificationStatus: "passed" };
  for (const [label, good] of [
    ["noPassedField", noPassedField],
    ["validStale", validStale],
    ["validEditThenPass", validEditThenPass],
    ["validGapStale", validGapStale],
    ["historical", historical],
  ]) {
    assert.equal(taskOutcome.isVinciTaskOutcome(good), true, `F7 accept: ${label}`);
  }
  assert.equal(taskOutcome.partialVerificationLine(noPassedField), undefined, "F7: missing passed renders no partial line");
  assert.equal(
    taskOutcome.partialVerificationLine(validStale),
    "Partially verified: required check `npm test` not run",
    "F7: valid stale renders not run",
  );
  assert.equal(
    taskOutcome.partialVerificationLine(validGapStale),
    "Partially verified: required check `npm test` failed",
    "F7: valid evidence-gap stale renders failed",
  );
});

test("F9-legacy-store: older store copies without memo symbols do not throw", async () => {
  const stateUrl = pathToFileURL(resolve(here, "../extensions/lib/verification-state.ts")).href;
  const outcomeUrl = pathToFileURL(resolve(here, "../extensions/lib/task-outcome.ts")).href;
  const script = `
    import assert from "node:assert/strict";
    import { createJiti } from "jiti/static";
    const loader = createJiti(import.meta.url, { moduleCache: false, tryNative: false, fsCache: false });
    const contract = await loader.import(${JSON.stringify(pathToFileURL(resolve(here, "../extensions/lib/verification-contract.ts")).href)}, { default: false });
    let current = contract.parseSharedVinciVerificationState({
      schemaVersion: 1,
      variant: "normal",
      status: "none",
      command: "",
      summary: "",
      requiredCommand: "",
      requiredSummary: "",
      mutationRevision: 0,
      verifiedRevision: -1,
      recoveryAttempts: 0,
      behavioralEvidenceRequired: false,
      behavioralEvidenceReason: "",
      behavioralVerifiedRevision: -1,
      diffInspectedRevision: -1,
      checkWarrantedRevision: -1,
      checkClass: "static",
      commandKey: "",
      requiredCommandKey: "",
      commandKeyCanonical: true,
      isReplayable: true,
      behavioralAttemptCommand: "",
      behavioralAttemptCommandKey: "",
      behavioralAttemptCommandKeyCanonical: true,
      behavioralAttemptCompleted: true,
    });
    const SET = Symbol.for("vinci.verification-state.set-internal");
    const HYDRATE = Symbol.for("vinci.verification-state.hydrate");
    const RESET = Symbol.for("vinci.verification-state.reset");
    const initial = current;
    Object.defineProperty(globalThis, "__vinciVerificationStateStore", {
      value: Object.freeze({
        getState: () => current,
        setState: (s) => { const p = contract.parseSharedVinciVerificationState(s); if (!p) return false; current = p; return true; },
        [SET](s) { current = s; },
        [HYDRATE](s) { const p = contract.parseSharedVinciVerificationState(s); if (!p) return false; current = p; return true; },
        [RESET]() { current = initial; },
      }),
      writable: false,
      configurable: false,
    });
    const verification = await loader.import(${JSON.stringify(stateUrl)}, { default: false });
    const taskOutcome = await loader.import(${JSON.stringify(outcomeUrl)}, { default: false });
    verification.recordVinciMutation();
    verification.recordVinciVerification("npm test", false, "1 failed");
    verification.recordVinciMutation();
    verification.recordVinciVerification("npm test -- money.test.js", true, "3 passed");
    assert.equal(verification.getVinciLockedPassCommand(), "");
    assert.equal(verification.getVinciRequiredCheckStatus(), "failed");
    const out = taskOutcome.buildVinciTaskOutcome({
      taskId: "legacy-store-task",
      messages: [],
      changedFiles: ["src/auth.ts"],
      verification: verification.getVinciVerificationState(),
    });
    assert.equal(out.state, "BLOCKED");
    assert.equal(out.requiredCheck?.passed, undefined);
    verification.restoreVinciVerificationStateWithMemo(initial, { passed: "x", requiredCheckRevision: 1 });
    assert.equal(verification.getVinciVerificationState().status, "none");
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: resolve(here, "../.."),
    stdio: "pipe",
  });
});
