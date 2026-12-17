// #370. Dispatch the compound through the shipped handlers. Only the subsequent
// execution messages are simulated, so no command supplied by a case runs.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti/static";

const cwd = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const loader = createJiti(import.meta.url, { moduleCache: false, fsCache: false, tryNative: false });
const verificationPath = resolve(cwd, "vinci/extensions/vinci-verification.ts");
const loopbreakPath = resolve(cwd, "vinci/extensions/vinci-loopbreak.ts");
const verification = await loader.import(verificationPath, { default: false });
const loopbreak = await loader.import(loopbreakPath, { default: false });
const state = await loader.import(resolve(cwd, "vinci/extensions/lib/verification-state.ts"), { default: false });
const { buildVinciTaskOutcome, clearVinciGitCheckpointDeclines, isVinciTaskOutcome } =
  await loader.import(resolve(cwd, "vinci/extensions/lib/task-outcome.ts"), { default: false });
const { ExtensionRunner } =
  await loader.import(resolve(cwd, "packages/coding-agent/src/core/extensions/runner.ts"), { default: false });

const direct = "node --test test/add.test.mjs";
const cat = "cat README.md";
const compound = `${direct} && ${cat}`;
const commit = "git commit -m x";
const withCommit = `npm test && ${commit}`;
const otherCwd = resolve(cwd, "vinci");

function extension(path, factory, entries) {
  const handlers = new Map();
  factory({
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(handler);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data, id: `e${entries.length + 1}` });
    },
    registerTool() {},
    registerCommand() {},
    sendMessage() {},
    events: { on() {}, emit() {} },
  });
  return { path, handlers };
}

function assistant(id, command) {
  return { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] };
}

function executed(command, id = "call-2", exitCode = 0, directory = cwd) {
  return [assistant(id, command), {
    role: "toolResult", toolName: "bash", toolCallId: id, isError: exitCode !== 0,
    content: [{ type: "text", text: exitCode ? `Command exited with code ${exitCode}` : "ok" }],
    details: { execution: { exitCode, cwd: directory, originalCommand: true } },
  }];
}

async function fixture(t, command = compound, otherHandler) {
  const taskId = t.name;
  t.after(() => clearVinciGitCheckpointDeclines(taskId));
  state.resetVinciVerificationState();
  const entries = [];
  const extensions = [extension(verificationPath, verification.default, entries)];
  if (otherHandler) extensions.push({ path: "<other>", handlers: new Map([["tool_call", [otherHandler]]]) });
  extensions.push(extension(loopbreakPath, loopbreak.default, entries));
  const sessionManager = {
    getSessionId: () => taskId,
    getBranch: () => entries,
    getEntries: () => entries,
    getSessionDir: () => cwd,
    getCwd: () => cwd,
  };
  const runner = new ExtensionRunner(extensions, { pendingProviderRegistrations: [] }, cwd, sessionManager, {});
  runner.bindCore({}, { getModel: () => undefined, getSignal: () => undefined });
  const toolCallId = "call-1";
  const result = await runner.emitToolCall({ type: "tool_call", toolName: "bash", toolCallId, input: { command } });
  assert.equal(result?.block, true);
  const stopped = [assistant(toolCallId, command), {
    role: "toolResult", toolName: "bash", toolCallId, isError: true,
    content: [{ type: "text", text: result.reason }], details: { vinciBlocked: true },
  }];
  function outcome(messages, priorOperations, directory = cwd) {
    return buildVinciTaskOutcome({
      taskId, messages, priorOperations, cwd: directory, changedFiles: [],
      verification: state.getVinciVerificationState(),
    });
  }
  function kept(value) {
    assert.equal(value.state, "BLOCKED");
    const op = value.requiredOperations?.find((item) => item.target === command);
    assert.equal(op?.reason, `The command "${command}" was not completed.`);
    return op;
  }
  function saved() {
    const first = outcome(stopped);
    kept(first);
    const prior = JSON.parse(JSON.stringify(first.requiredOperations));
    clearVinciGitCheckpointDeclines(taskId);
    return prior;
  }
  return { stopped, outcome, kept, saved };
}

function cleared(value) {
  assert.notEqual(value.state, "BLOCKED");
  assert.deepEqual(value.requiredOperations ?? [], []);
}

test("C1 direct passes without tracked cat", async (t) => {
  const f = await fixture(t);
  cleared(f.outcome([...f.stopped, ...executed(direct)]));
});

test("C2 direct and tracked cat pass", async (t) => {
  const f = await fixture(t);
  cleared(f.outcome([...f.stopped, ...executed(direct), ...executed(cat, "call-3")]));
});

test("C3 saved check with empty post", async (t) => {
  // Check-last chains are already direct. Exercise the empty-post contract on a saved operation.
  const check = "cd vinci && npm test";
  assert.equal(verification.isDirectVerificationCommand(check), true);
  assert.equal(loopbreak.compoundCheckShape(check), undefined);
  const f = await fixture(t, `${check} && pwd`);
  const prior = f.saved();
  prior[0].compoundCheck = { direct: check, post: "", postReadOnly: false, cwd };
  cleared(f.outcome(executed(check), prior));
});

test("C4 continue after registry reset", async (t) => {
  const f = await fixture(t);
  const prior = f.saved();
  cleared(f.outcome(executed(direct), prior));
  assert.equal(f.kept(f.outcome([...f.stopped, ...executed(direct)])).compoundCheck, undefined);
});

test("K1 missing commit", async (t) => {
  const f = await fixture(t, withCommit);
  f.kept(f.outcome([...f.stopped, ...executed("npm test")]));
});

test("K1b direct and commit pass", async (t) => {
  const f = await fixture(t, withCommit);
  cleared(f.outcome([...f.stopped, ...executed("npm test"), ...executed(commit, "call-3")]));
});

test("K2 direct fails", async (t) => {
  const f = await fixture(t);
  f.kept(f.outcome([...f.stopped, ...executed(direct, "call-2", 1)]));
});

test("K3 later failure supersedes pass", async (t) => {
  const f = await fixture(t);
  f.kept(f.outcome([...f.stopped, ...executed(direct), ...executed(direct, "call-3", 1)]));
});

test("K4 pass before refusal", async (t) => {
  const f = await fixture(t);
  f.kept(f.outcome([...executed(direct), ...f.stopped]));
});

test("K4b pass in same assistant message", async (t) => {
  const f = await fixture(t);
  const [call, result] = executed(direct);
  f.stopped[0].content.push(...call.content);
  f.kept(f.outcome([...f.stopped, result]));
});

test("K5 execution cwd differs", async (t) => {
  const f = await fixture(t);
  f.kept(f.outcome([...f.stopped, ...executed(direct, "call-2", 0, otherCwd)]));
});

test("K5b continue in another cwd", async (t) => {
  const f = await fixture(t);
  f.kept(f.outcome(executed(direct, "call-2", 0, otherCwd), f.saved(), otherCwd));
});

test("K6 different check passes", async (t) => {
  const f = await fixture(t);
  f.kept(f.outcome([...f.stopped, ...executed("node --test test/other.test.mjs")]));
});

for (const post of ["cat a > b", "cat a | sh", "git diff --output=f", "ls; rm x", "echo done"]) {
  test(`K7 unsafe post ${post}`, async (t) => {
    const command = `npm test && ${post}`;
    const rejected = post === "cat a > b" || post === "cat a | sh";
    assert.deepEqual(loopbreak.compoundCheckShape(command), rejected ? undefined : { direct: "npm test", post });
    assert.equal(loopbreak.isReadOnlyShellCommand(post, cwd), false);
    const f = await fixture(t, command, rejected ? () => ({ block: true, reason: "Held" }) : undefined);
    const op = f.kept(f.outcome([...f.stopped, ...executed("npm test")]));
    assert.deepEqual(op.compoundCheck, rejected ? undefined : { direct: "npm test", post, postReadOnly: false, cwd });
  });
}

test("K8 another handler copies refusal", async (t) => {
  const f = await fixture(t, compound, () => ({
    block: true,
    reason: `Run the check as one direct command: ${direct}. Run ${cat} separately after the check if you still need it.`,
  }));
  assert.equal(f.kept(f.outcome([...f.stopped, ...executed(direct)])).compoundCheck, undefined);
});

test("K9 malformed saved check", async (t) => {
  const f = await fixture(t);
  const prior = f.saved();
  for (const invalid of [{ direct: 1 }, { direct: "" }, { post: null }, { postReadOnly: "true" }, { cwd: false }, { cwd: "." }]) {
    prior[0].compoundCheck = { direct, post: cat, postReadOnly: true, cwd, ...invalid };
    const value = f.outcome(executed(direct), prior);
    assert.equal(isVinciTaskOutcome(value), true);
    f.kept(value);
  }
});

test("K10 missing id, missing result or conflicting results", async (t) => {
  const f = await fixture(t);
  const [call, pass] = executed(direct, "call-3");
  const [, fail] = executed(direct, "call-3", 1);
  for (const attempt of [[assistant(undefined, direct), pass], [call], [call, fail, pass]]) {
    f.kept(f.outcome([...f.stopped, ...executed(direct), ...attempt]));
  }
});
