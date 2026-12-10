import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { createJiti } from "jiti/static";
import { Type } from "typebox";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scratch = mkdtempSync(join(tmpdir(), "cli4-"));
process.env.VINCI_CODE = "1";
process.env.VINCI_NO_VERIFY = "1";
process.env.GIT_CEILING_DIRECTORIES = scratch;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = join(scratch, "gitconfig");

const loader = createJiti(import.meta.url, {
  moduleCache: true, tryNative: false, fsCache: false,
  alias: {
    "@earendil-works/pi-agent-core": resolve(root, "packages/agent/src/index.ts"),
    "@earendil-works/pi-tui": resolve(root, "packages/tui/src/index.ts"),
  },
});
const load = (name) => loader.import(resolve(root, name), { default: false });
const core = (name) => load(`packages/coding-agent/src/core/${name}.ts`);
const { Agent } = await load("packages/agent/src/index.ts");
const { AgentSession } = await core("agent-session");
const { SessionManager } = await core("session-manager");
const { SettingsManager } = await core("settings-manager");
const { createEventBus } = await core("event-bus");
const { createExtensionRuntime, loadExtensionFromFactory } = await core("extensions/loader");
const { runPrintMode } = await load("packages/coding-agent/src/modes/print-mode.ts");
const { InteractiveMode } = await load("packages/coding-agent/src/modes/interactive/interactive-mode.ts");
const { default: loopbreak } = await load("vinci/extensions/vinci-loopbreak.ts");
const { default: receipt } = await load("vinci/extensions/vinci-receipt.ts");

const closing = "The first attempt is over.";
const resumeCommand = 'vinci -p -c "continue"';
const capLine = `Vinci stopped at the limit of 25 actions in one turn. To resume: ${resumeCommand} (same --session-dir).`;
const earlyFailure = "Injected failure before the next agent_start reached the session";
const noResources = { diagnostics: [] };

async function fixture({ withReceipt = false, failBeforeSecondStart = false } = {}) {
  const cwd = mkdtempSync(join(scratch, "task-"));
  const faux = createFauxCore({});
  const executed = [];
  const tool = (name) => ({
    name, label: name, description: `Record a ${name} in memory`,
    parameters: Type.Object({ path: Type.String(), ...(name === "write" ? { content: Type.String() } : {}) }),
    async execute(id) {
      executed.push(id);
      return { content: [{ type: "text", text: "Recorded" }] };
    },
  });
  const runtime = createExtensionRuntime();
  const bus = createEventBus();
  const extensions = [await loadExtensionFromFactory(loopbreak, cwd, bus, runtime, "loopbreak")];
  if (withReceipt) extensions.push(await loadExtensionFromFactory(receipt, cwd, bus, runtime, "receipt"));
  const agent = new Agent({
    initialState: { model: faux.getModel() },
    streamFn: faux.streamSimple,
    toolExecution: "sequential",
  });
  if (failBeforeSecondStart) {
    // The agent reports a failed listener through its normal run failure path. The session
    // receives that agent_end even though this earlier listener blocked agent_start delivery.
    let started = false;
    agent.subscribe((event) => {
      if (event.type !== "agent_start") return;
      if (started) throw new Error(earlyFailure);
      started = true;
    });
  }
  const session = new AgentSession({
    agent, cwd, sessionManager: SessionManager.inMemory(cwd),
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
    modelRegistry: { hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true }) },
    initialActiveToolNames: ["read", "write"],
    baseToolsOverride: { read: tool("read"), write: tool("write") },
    resourceLoader: {
      getExtensions: () => ({ extensions, errors: [], runtime }),
      getSkills: () => ({ ...noResources, skills: [] }),
      getPrompts: () => ({ ...noResources, prompts: [] }),
      getThemes: () => ({ ...noResources, themes: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => undefined,
      getAppendSystemPrompt: () => [],
      extendResources() {},
    },
  });
  return { session, faux, executed };
}

function call(name, id) {
  return fauxToolCall(name, { path: `${id}.txt`, ...(name === "write" ? { content: "fixture" } : {}) }, { id });
}

function exhaust({ lookups = 0, writes = 26 } = {}) {
  const actions = Array.from({ length: writes }, (_, index) => call("write", `write-${index + 1}`));
  const reads = Array.from({ length: lookups }, (_, index) => call("read", `read-${index + 1}`));
  // Interleave writes to keep the lookup budget independent of the read-convergence steer.
  const readsPerWrite = Math.ceil(lookups / 25);
  return fauxAssistantMessage([
    ...actions.slice(0, 25).flatMap((action, index) => [
      action, ...reads.slice(index * readsPerWrite, (index + 1) * readsPerWrite),
    ]),
    ...actions.slice(25),
  ], { stopReason: "toolUse" });
}

async function bindInteractive(session, warnings) {
  // Run the production binding and key handlers with an in-memory editor and no terminal.
  const mode = Object.create(InteractiveMode.prototype);
  let editorText = "";
  Object.assign(mode, {
    runtimeHost: { session }, ui: { requestRender() {} }, compactionQueuedMessages: [],
    editor: { getText: () => editorText, setText: (text) => { editorText = text; }, onAction() {} },
    createExtensionUIContext: () => ({ notify: (message, level) => { if (level === "warning") warnings.push(message); } }),
    setupAutocompleteProvider() {}, setupExtensionShortcuts() {}, showLoadedResources() {},
    showStartupNoticesIfNeeded() {}, updatePendingMessagesDisplay() {},
    showExtensionError(path, event, error) { assert.fail(`${path} failed in ${event}: ${error}`); },
  });
  mode.defaultEditor = mode.editor;
  mode.setupKeyHandlers();
  await mode.bindCurrentSessionExtensions();
  return mode;
}

async function withDeferredTurnstop(run) {
  const timers = [];
  const schedule = globalThis.setTimeout;
  // Fire the production scheduling callback at a known streaming boundary.
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms === 200) timers.push(() => callback(...args));
    else return schedule(callback, ms, ...args);
  };
  try {
    return await run(() => {
      assert.equal(timers.length, 1, "the fourth firm block scheduled one deferred turnstop");
      timers.shift()();
    });
  } finally {
    globalThis.setTimeout = schedule;
  }
}

async function interactive({ inputs, first, after = [], onClosing, onResuming, failure }) {
  const { session, faux, executed } = await fixture();
  const warnings = [];
  const mode = await bindInteractive(session, warnings);
  faux.setResponses([first, fauxAssistantMessage(closing), ...after]);
  const timeline = [];
  let resumption;
  let submitted = false;
  let submission;
  if (failure) {
    const originalPrompt = session.agent.prompt.bind(session.agent);
    session.agent.prompt = async (...args) => {
      await originalPrompt(...args);
      if (timeline.filter((event) => event === "agent_end").length === 1) throw failure;
    };
  }
  // This is the same prompt/steer call the terminal makes from the editor while streaming.
  const unsubscribe = session.agent.subscribe(async (event) => {
    if (event.type === "agent_start" || event.type === "agent_end") timeline.push(event.type);
    if (event.type === "message_start" && event.message.role === "user") {
      timeline.push(event.message.content[0].text);
    }
    if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
    if (!submitted) {
      submitted = true;
      submission = (async () => {
        assert.ok(session.isStreaming, "submission occurs while the assistant streams its answer");
        for (const input of inputs) await session.prompt(input, { streamingBehavior: "steer" });
        await onClosing?.({ session, mode });
      })();
      await submission;
    } else if (!resumption && onResuming && timeline.includes("continue") && timeline.includes("agent_end")) {
      resumption = Promise.resolve().then(() => onResuming(session));
      await resumption;
    }
  });
  try {
    const prompt = session.prompt("Write the requested files.");
    if (failure) {
      await assert.rejects(prompt, (error) => error === failure, "the aborted prompt rejects with the injected error");
      await session.prompt("Write the next requested file.");
    } else {
      await prompt;
    }
    assert.ok(submitted, "the closing answer reached its streaming delta");
    await submission;
    await resumption;
    return { timeline, executed, warnings, editorText: mode.editor.getText() };
  } finally {
    unsubscribe();
    session.dispose();
  }
}

async function headless(mode, { capped = true, secondTurn = false, failBeforeSecondStart = false, closingText = closing } = {}) {
  const { session, faux, executed } = await fixture({ withReceipt: true, failBeforeSecondStart });
  const nextPrompt = "Read the next request.";
  const responses = [exhaust({ writes: capped ? 26 : 25 }), fauxAssistantMessage(closingText)];
  if (secondTurn) responses.push(fauxAssistantMessage("The next request is complete."));
  faux.setResponses(responses);
  const actionLimits = [];
  const originalPrompt = session.prompt.bind(session);
  session.prompt = async (...args) => {
    await originalPrompt(...args);
    actionLimits.push(session.vinciActionLimit);
  };
  const runtime = { session, setRebindSession() {}, async dispose() { session.dispose(); } };
  const stdout = [];
  const stderr = [];
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  process.stdout.write = (chunk, callback) => { stdout.push(String(chunk)); callback?.(); return true; };
  process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
  try {
    const exitCode = await runPrintMode(runtime, {
      mode, initialMessage: "Write the requested files.", messages: secondTurn ? [nextPrompt] : [],
    });
    assert.equal(executed.length, 25, "exactly the first 25 writes execute");
    if (capped && !secondTurn) assert.equal(exitCode, 3, "the production receipt and print mode return exit 3");
    return { stdout: stdout.join(""), stderr: stderr.join(""), actionLimits };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}

function jsonEvents(stdout) {
  return stdout.trim().split("\n").map(JSON.parse);
}

function hasActionLimit(value) {
  return value !== null && typeof value === "object" &&
    (Object.hasOwn(value, "vinciActionLimit") || Object.values(value).some(hasActionLimit));
}

async function capturePrint(session, mode) {
  const stdout = [];
  const stderr = [];
  const ends = [];
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "agent_end") {
      // This listener runs before print mode's listener for the same event.
      ends.push({ willRetry: event.willRetry, limit: session.vinciActionLimit, stderrOffset: stderr.length });
    }
  });
  const runtime = { session, setRebindSession() {}, async dispose() { session.dispose(); } };
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  process.stdout.write = (chunk, callback) => { stdout.push(String(chunk)); callback?.(); return true; };
  process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
  try {
    const exitCode = await runPrintMode(runtime, { mode, initialMessage: "Write the requested files." });
    return { stdout: stdout.join(""), stderr, ends, exitCode };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
    unsubscribe();
  }
}

async function retryAtActionCap(mode, { textOnlyRetry = false } = {}) {
  const { session, faux, executed } = await fixture();
  session.settingsManager.setRetryEnabled(true);
  const retryWrites = Array.from({ length: 26 }, (_, index) => call("write", `retry-write-${index + 1}`));
  faux.setResponses([
    exhaust(),
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" }),
    ...(textOnlyRetry ? [] : [fauxAssistantMessage(retryWrites, { stopReason: "toolUse" })]),
    fauxAssistantMessage(closing),
  ]);
  const result = await capturePrint(session, mode);
  assert.deepEqual(result.ends.map(({ willRetry, limit }) => [willRetry, limit]), [[true, 25], [false, 25]],
    "the provider error will retry with the cap set and the retry also ends capped");
  assert.equal(executed.filter((id) => /^write-/.test(id)).length, 25, "the initial attempt stops at 25 writes");
  assert.equal(executed.filter((id) => /^retry-write-/.test(id)).length, 0, "an ordinary provider retry never resets the action budget");
  assert.equal(result.exitCode, 0, "the provider retry completes with a final answer");
  return { ...result, executed };
}

let failures = 0;
async function check(name, run) {
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name} (${error.code ?? error.name}): ${error.message.split("\n")[0]}`);
  }
}

try {
  await check("T1 streaming continue starts a fresh turn and resets both budgets", async () => {
    const { timeline, executed } = await interactive({
      inputs: ["continue"], first: exhaust({ lookups: 120 }),
      after: [
        fauxAssistantMessage([call("read", "resumed-read"), call("write", "resumed-write")], { stopReason: "toolUse" }),
        fauxAssistantMessage("The requested next step ran."),
      ],
    });
    assert.equal(executed.filter((id) => /^read-/.test(id)).length, 120, "the first turn spends the lookup budget");
    assert.equal(executed.filter((id) => /^write-/.test(id)).length, 25, "the first turn spends the action budget");
    assert.deepEqual(timeline.slice(2), ["agent_end", "agent_start", "continue", "agent_end"],
      `continue starts only after the capped turn ends (observed ${timeline.slice(2).join(", ")})`);
    assert.deepEqual(executed.slice(-2), ["resumed-read", "resumed-write"], "fresh budgets permit a read and a write");
  });

  await check("T2 only continue after the cap is routed away from steering", async () => {
    const instruction = "Show me the remaining files.";
    const capped = await interactive({
      inputs: [instruction, "continue"], first: exhaust(),
      after: [fauxAssistantMessage("Here are the remaining files."), fauxAssistantMessage("Resuming the task.")],
    });
    const uncapped = await interactive({
      inputs: ["continue"], first: exhaust({ writes: 25 }), after: [fauxAssistantMessage("Keeping the same task in view.")],
    });
    assert.deepEqual(uncapped.timeline.slice(2), ["continue", "agent_end"], "continue steers when no action was refused");
    assert.equal(capped.timeline[2], instruction, "a different instruction still steers after a cap");
    assert.deepEqual(capped.timeline.slice(3), ["agent_end", "agent_start", "continue", "agent_end"],
      "only the capped continue crosses the agent-run boundary");
  });

  await check("T3 print reports the cap and recovery on stderr and exits 3", async () => {
    const { stdout, stderr } = await headless("text");
    assert.equal(stdout, `${closing}\n`, "text stdout contains only the final answer");
    assert.equal(stderr, `${capLine}\n`, "Vinci emits exactly one cap and recovery line on stderr");
  });

  await check("T4 JSON reports the structured action limit and recovery", async () => {
    const { stdout, stderr } = await headless("json");
    const events = jsonEvents(stdout);
    const marked = events.filter((event) => event.vinciActionLimit !== undefined);
    assert.deepEqual(marked.map(({ type, vinciActionLimit }) => [type, vinciActionLimit]),
      [["agent_end", { limit: 25, resumeCommand }]], "one terminal JSON event carries the action limit and recovery command");
    assert.equal(stderr, `${capLine}\n`, "JSON mode has the same single stderr diagnostic");
  });

  await check("T4b JSON masks secret in action-limit agent_end while keeping closing text", async () => {
    const syntheticSecret = `${"gh"}p_${"Q1w2E3r4T5y6"}${"U7i8O9p0A1s2"}${"D3f4G5h6J7k8"}`;
    const { stdout } = await headless("json", { closingText: `${closing} token=${syntheticSecret}` });
    for (let start = 0; start + 12 <= syntheticSecret.length; start += 4) {
      assert.equal(stdout.includes(syntheticSecret.slice(start, start + 12)), false,
        "capped JSON stream must never leak raw secret bytes");
    }
    const events = jsonEvents(stdout);
    const ends = events.filter((event) => event.type === "agent_end");
    assert.equal(ends.length, 1, "capped run emits one terminal agent_end event");
    assert.deepEqual(ends[0].vinciActionLimit, { limit: 25, resumeCommand },
      "masked action-limit agent_end retains vinciActionLimit");
    const text = (ends[0].messages ?? [])
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
    assert.ok(text.includes("‹redacted›"), "action-limit agent_end contains the redaction placeholder");
    assert.ok(text.includes(closing), "action-limit agent_end preserves non-secret closing text");
  });

  await check("R1a cap turnstop keeps one fresh continue and ignores a timer from an ended run", async () => {
    const ranFresh = ["agent_end", "agent_start", "continue", "agent_end"];
    // The naturally settling run can consume one answer per queued stop steer before continuing.
    const after = Array.from({ length: 5 }, () => fauxAssistantMessage("The next answer ran."));
    const capped = await withDeferredTurnstop((fire) => interactive({
      inputs: ["continue"], first: exhaust({ writes: 29 }), after,
      onClosing: ({ session }) => {
        const signal = session.agent.signal;
        fire();
        assert.equal(signal.aborted, true, "the cap timer aborts the original run");
      },
    }));
    assert.deepEqual(capped.timeline.slice(2), ranFresh, "the cap abort preserves exactly one fresh continue");

    let freshSignal;
    const settled = await withDeferredTurnstop((fire) => interactive({
      inputs: ["continue"], first: exhaust({ writes: 29 }), after,
      onResuming: (session) => {
        freshSignal = session.agent.signal;
        fire();
      },
    }));
    assert.deepEqual(settled.timeline.slice(2), ranFresh,
      `continue starts after the capped run settles (observed ${settled.timeline.slice(2).join(", ")})`);
    assert.equal(freshSignal?.aborted, false, "the old timer cannot abort the fresh run");
  });

  await check("R1b Escape and other aborts drop the queued continue while restoring ordinary steering", async () => {
    const instruction = "Show me the remaining files.";
    const result = await interactive({
      inputs: ["continue", instruction], first: exhaust(),
      onClosing: ({ session, mode }) => {
        const signal = session.agent.signal;
        mode.defaultEditor.onEscape();
        assert.equal(signal.aborted, true, "Escape aborts the original run");
      },
    });
    const extensionAbort = await interactive({
      inputs: ["continue", instruction], first: exhaust(),
      onClosing: ({ session }) => session.extensionRunner.createContext().abort(),
      after: [fauxAssistantMessage("Unexpected continue.")],
    });
    assert.deepEqual([result.timeline.slice(2), extensionAbort.timeline.slice(2)], [["agent_end"], ["agent_end"]],
      "Escape and a non-turnstop extension abort both end the capped run without a new turn");
    assert.deepEqual([result.editorText, extensionAbort.editorText], [instruction, instruction],
      "both aborts restore ordinary steering and discard the fresh continue");
  });

  await check("R1c an aborted prompt that throws cannot replay continue after the next prompt", async () => {
    const failure = new Error("Injected prompt rejection after the cap abort");
    const result = await withDeferredTurnstop((fire) => interactive({
      inputs: ["continue"], first: exhaust({ writes: 29 }), failure,
      after: [fauxAssistantMessage("The next prompt ran."), fauxAssistantMessage("Unexpected replay.")],
      onClosing: ({ session }) => {
        const signal = session.agent.signal;
        fire();
        assert.equal(signal.aborted, true, "the run was aborted before the prompt rejected");
      },
    }));
    assert.deepEqual(result.timeline.slice(2), ["agent_end", "agent_start", "Write the next requested file.", "agent_end"],
      "only the next prompt runs after the rejected prompt");
  });

  await check("R2 two rapid continues queue and start one fresh turn", async () => {
    let pending;
    const result = await interactive({
      inputs: ["continue", "continue"], first: exhaust(),
      after: [fauxAssistantMessage("Continuing once."), fauxAssistantMessage("Unexpected duplicate.")],
      onClosing: ({ session }) => { pending = session.getFollowUpMessages(); },
    });
    assert.deepEqual(pending, ["continue"], "the capped answer has one queued continue");
    assert.deepEqual(result.timeline.slice(2), ["agent_end", "agent_start", "continue", "agent_end"],
      "one fresh turn follows the capped answer");
  });

  await check("R3 agent_end clears the cap and a later uncapped turn carries no stale stop", async () => {
    const settledLimits = [];
    for (const mode of ["text", "json"]) {
      const { stdout, stderr, actionLimits } = await headless(mode, { secondTurn: true });
      assert.equal(stderr, `${capLine}\n`, `${mode} reports the first turn's cap only`);
      if (mode === "json") {
        const ends = jsonEvents(stdout).filter((event) => event.type === "agent_end");
        assert.deepEqual(ends.map((event) => event.vinciActionLimit), [{ limit: 25, resumeCommand }, undefined],
          "only the capped agent_end carries the field");
      }
      settledLimits.push(actionLimits);
    }
    assert.deepEqual(settledLimits, [[undefined, undefined], [undefined, undefined]],
      "text and JSON both clear the marker before the next prompt starts");
  });

  await check("R4 print without an action cap emits no cap line", async () => {
    const { stdout, stderr } = await headless("text", { capped: false });
    assert.equal(stdout, `${closing}\n`, "an uncapped run prints its answer");
    assert.doesNotMatch(stderr, /Vinci stopped at the limit of .* actions in one turn/, "stderr has no action-cap line");
    const later = await headless("text", { secondTurn: true, failBeforeSecondStart: true });
    assert.ok(later.stderr.includes(earlyFailure), "print reports the uncapped second run's early failure");
    assert.deepEqual(later.stderr.split("\n").filter((line) => line === capLine), [capLine],
      "the uncapped second run emits no cap line even if the session never saw its agent_start");
  });

  await check("R4 JSON without an action cap emits no vinciActionLimit field", async () => {
    const { stdout } = await headless("json", { capped: false });
    const events = jsonEvents(stdout);
    assert.ok(events.some((event) => event.type === "agent_end"), "the uncapped JSON stream includes agent_end");
    assert.equal(events.some(hasActionLimit), false, "no JSON event contains the action-limit field");
    const later = jsonEvents((await headless("json", { secondTurn: true, failBeforeSecondStart: true })).stdout);
    const recoveryEvents = later.slice(later.findIndex((event) => event.type === "agent_end") + 1);
    assert.ok(recoveryEvents.some((event) => event.type === "agent_end" &&
      event.messages.some((message) => message.errorMessage === earlyFailure)),
    "the uncapped second run emits its failure through agent_end");
    assert.equal(recoveryEvents.some(hasActionLimit), false, "the uncapped second run carries no action-limit field");
  });

  await check("R5 the action-limit warning names Escape as the interrupt key", async () => {
    const { warnings } = await interactive({ inputs: [], first: exhaust() });
    assert.deepEqual(warnings.filter((warning) => warning.includes("25 actions")), [
      "Vinci reached the limit of 25 actions for this turn — telling it to stop and answer. Press Escape if you want to step in.",
    ], "the action-cap warning names the default interrupt key");
  });

  await check("P3-1 a non-ceiling fourth hard block preserves exactly one fresh continue", async () => {
    const result = await withDeferredTurnstop((fire) => interactive({
      inputs: ["continue"], first: exhaust(), after: [fauxAssistantMessage("Continuing once.")],
      onClosing: async ({ session }) => {
        assert.equal(session.vinciActionLimit, 25, "the action cap supplied the first firm block");
        assert.deepEqual(session.getFollowUpMessages(), ["continue"], "continue is queued before the repeat blocks");
        const { extensionRunner: runner } = session;
        const createContext = runner.createContext.bind(runner);
        // Exercise the real read-only shell hook with escalation disabled and no shell execution.
        runner.createContext = () => Object.defineProperty(createContext(), "model", { value: undefined });
        const blocks = [];
        for (let i = 1; i <= 5; i++) {
          const result = await runner.emitToolCall({
            type: "tool_call", toolName: "bash", toolCallId: `status-${i}`, input: { command: "git status" },
          });
          blocks.push(result?.reason);
        }
        const actionCapReason =
          "Vinci reached the limit of 25 actions allowed in one turn before finishing. Type continue to start a fresh turn on the same task.";
        assert.deepEqual(blocks, [undefined, undefined,
          ...Array(3).fill(actionCapReason),
        ], "three post-cap repeat blocks follow the first action-cap block with the authoritative cap reason");
        const signal = session.agent.signal;
        fire();
        assert.equal(signal.aborted, true, "the repeat block's timer aborts the original run");
      },
    }));
    assert.deepEqual(result.timeline.slice(2), ["agent_end", "agent_start", "continue", "agent_end"],
      "the mixed-block turnstop preserves one fresh continue");
  });

  await check("P3-2 a second continue-like input while one is queued emits a warning", async () => {
    const results = [];
    for (const input of ["continue and fix X", "keep going"]) {
      results.push(await interactive({
        inputs: ["continue", input], first: exhaust(),
        after: [fauxAssistantMessage("Continuing once."), fauxAssistantMessage("Unexpected extra response.")],
      }));
    }
    const notice = "A continue is already queued. Resend any additional instructions after the next turn starts.";
    assert.deepEqual(results.map(({ warnings }) => warnings.filter((warning) => warning.includes("already queued"))),
      [[notice], [notice]], "the terminal warns about both the amended continue and the plain alias");
    const freshTurn = ["agent_end", "agent_start", "continue", "agent_end"];
    assert.deepEqual(results.map(({ timeline }) => timeline.slice(2)), [freshTurn, freshTurn],
      "both submissions keep the original continue as the single fresh turn");
  });

  await check("Lookup-cap warning names Escape as the interrupt key", async () => {
    const { warnings } = await interactive({ inputs: [], first: exhaust({ lookups: 121, writes: 25 }) });
    assert.deepEqual(warnings.filter((warning) => warning.includes("120 read-only lookups")), [
      "Vinci reached the limit of 120 read-only lookups for this turn — telling it to stop and answer. Press Escape if you want to step in.",
    ], "the lookup-cap warning names the default interrupt key");
  });

  await check("N1 print skips the cap line on a will-retry agent_end", async () => {
    const { stdout, stderr, ends: [retryEnd, finalEnd] } = await retryAtActionCap("text");
    assert.equal(stdout, `${closing}\n`, "print emits the answer from the completed retry");
    assert.doesNotMatch(stderr.slice(retryEnd.stderrOffset, finalEnd.stderrOffset).join(""), /Vinci stopped at the limit/,
      "stderr has no cap line on the will-retry agent_end");
    assert.equal(stderr.slice(finalEnd.stderrOffset).join(""), `${capLine}\n`,
      "stderr has one cap line on the final capped agent_end");
  });

  await check("N1 JSON skips vinciActionLimit on a will-retry agent_end", async () => {
    const { stdout } = await retryAtActionCap("json");
    const ends = jsonEvents(stdout).filter((event) => event.type === "agent_end");
    assert.deepEqual(ends.map((event) => event.willRetry), [true, false],
      "JSON publishes the retrying and final agent_end events");
    assert.equal(Object.hasOwn(ends[0], "vinciActionLimit"), false,
      "JSON has no vinciActionLimit field on the will-retry agent_end");
    assert.deepEqual(ends[1].vinciActionLimit, { limit: 25, resumeCommand },
      "the final capped agent_end carries vinciActionLimit");
  });

  await check("N1b text-only retry preserves action-cap diagnostics on terminal agent_end", async () => {
    for (const mode of ["text", "json"]) {
      const { stdout, stderr, ends: [retryEnd, finalEnd] } = await retryAtActionCap(mode, { textOnlyRetry: true });
      assert.doesNotMatch(stderr.slice(retryEnd.stderrOffset, finalEnd.stderrOffset).join(""), /Vinci stopped at the limit/,
        `${mode} text-only retry: stderr has no cap line on willRetry agent_end`);
      assert.equal(stderr.slice(finalEnd.stderrOffset).join(""), `${capLine}\n`,
        `${mode} text-only retry: stderr emits cap line on terminal agent_end`);
      if (mode === "json") {
        const ends = jsonEvents(stdout).filter((event) => event.type === "agent_end");
        assert.deepEqual(ends.map((event) => event.willRetry), [true, false]);
        assert.equal(Object.hasOwn(ends[0], "vinciActionLimit"), false);
        assert.deepEqual(ends[1].vinciActionLimit, { limit: 25, resumeCommand });
      }
    }
  });

  await check("N2 extension streaming steer during auto-continuation does not steal budget from deferred user follow-up", async () => {
    const { session, faux, executed } = await fixture();
    const firstTurnWrites = Array.from({ length: 25 }, (_, i) => call("write", `turn1-write-${i + 1}`));
    faux.setResponses([
      fauxAssistantMessage(firstTurnWrites, { stopReason: "toolUse" }),
      fauxAssistantMessage("Partial answer truncated at length.", { stopReason: "length" }),
      fauxAssistantMessage("Continuing carefully."),
      fauxAssistantMessage("Auto-continuation handled extension steer."),
      fauxAssistantMessage([call("write", "fresh-followup-write-1")], { stopReason: "toolUse" }),
      fauxAssistantMessage("Fresh user follow-up succeeded."),
    ]);
    let sentQueued = false;
    let queuedPromises;
    const unsubscribe = session.agent.subscribe((event) => {
      if (sentQueued || event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
      if (!String(event.assistantMessageEvent.delta).includes("Continuing")) return;
      sentQueued = true;
      queuedPromises = Promise.all([
        session.prompt("Complete the next user request.", { source: "interactive", streamingBehavior: "followUp" }),
        session.prompt("Extension mid-run guidance.", { source: "extension", streamingBehavior: "steer" }),
      ]);
    });
    try {
      await session.prompt("Write 25 files first.");
      await queuedPromises;
      await session.agent.waitForIdle();
      assert.equal(sentQueued, true, "auto-continuation test queued followUp and extension steer during streaming");
      assert.equal(executed.includes("fresh-followup-write-1"), true, "deferred user follow-up gets a fresh 25-action budget");
    } finally {
      unsubscribe();
      session.dispose();
    }
  });

  await check("M5 print keeps a streaming continue in the capped run", async () => {
    const { session, faux } = await fixture();
    faux.setResponses([exhaust(), fauxAssistantMessage(closing), fauxAssistantMessage("Continue was handled.")]);
    const timeline = [];
    let submission;
    let atSubmission;
    const unsubscribe = session.agent.subscribe(async (event) => {
      if (event.type === "agent_start" || event.type === "agent_end") timeline.push(event.type);
      if (event.type === "message_start" && event.message.role === "user" &&
          event.message.content[0]?.text === "continue") timeline.push("continue");
      if (submission || event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
      atSubmission = { streaming: session.isStreaming, limit: session.vinciActionLimit };
      submission = session.prompt("continue", { streamingBehavior: "steer" });
      await submission;
    });
    try {
      const { exitCode } = await capturePrint(session, "text");
      await submission;
      assert.deepEqual(atSubmission, { streaming: true, limit: 25 }, "continue is submitted while capped and streaming");
      assert.deepEqual(timeline, ["agent_start", "continue", "agent_end"],
        "print delivers streaming continue inside the capped run");
      assert.equal(exitCode, 0, "print completes the prompt after consuming continue");
    } finally {
      unsubscribe();
    }
  });
  await check("Capped length-continuation preserves action-cap marker so typed continue gets fresh budget", async () => {
    const { session, faux, executed } = await fixture();
    await bindInteractive(session, []);
    faux.setResponses([
      exhaust({ writes: 26 }),
      fauxAssistantMessage("Partial closing answer.", { stopReason: "length" }),
      fauxAssistantMessage("Continued closing text."),
      fauxAssistantMessage([call("write", "fresh-continue-after-length")], { stopReason: "toolUse" }),
      fauxAssistantMessage("Continue turn completed."),
    ]);
    let sentContinue = false;
    let continuePromise;
    const unsubscribe = session.agent.subscribe((event) => {
      if (sentContinue || event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
      if (!String(event.assistantMessageEvent.delta).includes("Continued")) return;
      sentContinue = true;
      continuePromise = session.prompt("continue", { source: "interactive", streamingBehavior: "followUp" });
    });
    try {
      await session.prompt("Write 26 files first.");
      await continuePromise;
      await session.agent.waitForIdle();
      assert.equal(sentContinue, true, "typed continue during length auto-continuation");
      assert.equal(executed.includes("fresh-continue-after-length"), true,
        "typed continue after length auto-continuation starts a fresh 25-action budget");
    } finally {
      unsubscribe();
      session.dispose();
    }
  });

  await check("R21 F3 queued continue during Run 1 survives deferred turnstop in length auto-continuation", async () => {
    const { session, faux, executed } = await fixture();
    await bindInteractive(session, []);
    const result = await withDeferredTurnstop(async (fireTurnstop) => {
      faux.setResponses([
        exhaust({ writes: 26 }),
        fauxAssistantMessage("Partial closing answer.", { stopReason: "length" }),
        fauxAssistantMessage(
          [call("write", "blocked-b1"), call("write", "blocked-b2"), call("write", "blocked-b3")],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Continued length answer hitting turnstop."),
        fauxAssistantMessage([call("write", "fresh-after-length-turnstop")], { stopReason: "toolUse" }),
        fauxAssistantMessage("Continue turn completed after length turnstop."),
      ]);
      let queuedInRun1 = false;
      let firedInRun2 = false;
      let abortedSignal;
      let continuePromise;
      const unsubscribe = session.agent.subscribe((event) => {
        if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
        const delta = String(event.assistantMessageEvent.delta);
        if (!queuedInRun1 && delta.includes("Partial")) {
          queuedInRun1 = true;
          continuePromise = session.prompt("continue", { source: "interactive", streamingBehavior: "followUp" });
        } else if (!firedInRun2 && delta.includes("Continued")) {
          firedInRun2 = true;
          abortedSignal = session.agent.signal;
          fireTurnstop();
        }
      });
      try {
        await session.prompt("Write 26 files first.");
        await continuePromise;
        await session.agent.waitForIdle();
        return { queuedInRun1, firedInRun2, abortedSignal };
      } finally {
        unsubscribe();
        session.dispose();
      }
    });
    assert.equal(result.queuedInRun1, true, "queued continue during original capped run");
    assert.equal(result.firedInRun2, true, "deferred turnstop fired inside length auto-continuation");
    assert.equal(result.abortedSignal?.aborted, true, "deferred turnstop aborted auto-continuation run");
    assert.equal(executed.includes("fresh-after-length-turnstop"), true,
      "queued continue from Run 1 still executes with a fresh 25-action budget");
  });

  await check("R22 F3 queued continue survives two deferred turnstops across Run 1 and Run 2 auto-continuation", async () => {
    const { session, faux, executed } = await fixture();
    await bindInteractive(session, []);
    const result = await withDeferredTurnstop(async (fireTurnstop) => {
      faux.setResponses([
        exhaust({ writes: 29 }),
        fauxAssistantMessage("Partial closing answer.", { stopReason: "length" }),
        fauxAssistantMessage(
          [call("write", "blocked-b1"), call("write", "blocked-b2")],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Continued length answer hitting second turnstop."),
        fauxAssistantMessage([call("write", "fresh-after-two-turnstops")], { stopReason: "toolUse" }),
        fauxAssistantMessage("Continue turn completed after two deferred turnstops."),
      ]);
      let queuedInRun1 = false;
      let firedInRun1 = false;
      let firedInRun2 = false;
      let abortedRun1Signal;
      let abortedRun2Signal;
      let continuePromise;
      const unsubscribe = session.agent.subscribe((event) => {
        if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
        const delta = String(event.assistantMessageEvent.delta);
        if (!queuedInRun1 && delta.includes("Partial")) {
          queuedInRun1 = true;
          continuePromise = session.prompt("continue", { source: "interactive", streamingBehavior: "followUp" });
          firedInRun1 = true;
          abortedRun1Signal = session.agent.signal;
          fireTurnstop();
        } else if (!firedInRun2 && delta.includes("Continued")) {
          firedInRun2 = true;
          abortedRun2Signal = session.agent.signal;
          fireTurnstop();
        }
      });
      try {
        await session.prompt("Write 26 files first.");
        await continuePromise;
        await session.agent.waitForIdle();
        return { queuedInRun1, firedInRun1, firedInRun2, abortedRun1Signal, abortedRun2Signal };
      } finally {
        unsubscribe();
        session.dispose();
      }
    });
    assert.equal(result.queuedInRun1, true, "queued continue during Run 1");
    assert.equal(result.firedInRun1, true, "first deferred turnstop fired in Run 1");
    assert.equal(result.firedInRun2, true, "second deferred turnstop fired in Run 2");
    assert.equal(result.abortedRun1Signal?.aborted, true, "Run 1 signal aborted by deferred turnstop");
    assert.equal(result.abortedRun2Signal?.aborted, true, "Run 2 signal aborted by deferred turnstop");
    assert.equal(executed.includes("fresh-after-two-turnstops"), true,
      "queued continue still executes with fresh budget when two deferred turnstops fire across Run 1 + Run 2");
  });

  await check("R23 F4 print and JSON exit 3 when deferred cap turnstop aborts final stream", async () => {
    for (const mode of ["text", "json"]) {
      const result = await withDeferredTurnstop(async (fireTurnstop) => {
        const { session, faux } = await fixture({ withReceipt: true });
        faux.setResponses([
          exhaust({ writes: 29 }),
          fauxAssistantMessage("Partial closing answer before deferred abort."),
        ]);
        let fired = false;
        const unsubscribe = session.agent.subscribe((event) => {
          if (!fired && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            fired = true;
            fireTurnstop();
          }
        });
        try {
          const captured = await capturePrint(session, mode);
          return { ...captured, fired };
        } finally {
          unsubscribe();
        }
      });
      assert.equal(result.fired, true, `${mode}: deferred turnstop fired during closing answer`);
      assert.equal(result.exitCode, 3, `${mode}: deferred cap abort returns exit 3`);
    }
  });

} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
