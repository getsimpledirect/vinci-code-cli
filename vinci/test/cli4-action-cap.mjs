import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { createJiti } from "jiti/static";
import { Type } from "typebox";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scratch = mkdtempSync(join(root, "../out/tmp/cli4-"));
process.env.VINCI_CODE = "1";
process.env.VINCI_NO_VERIFY = "1";
process.env.GIT_CEILING_DIRECTORIES = scratch;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = join(scratch, "gitconfig");

const loader = createJiti(import.meta.url, {
  moduleCache: true, tryNative: false, fsCache: false,
  alias: { "@earendil-works/pi-agent-core": resolve(root, "packages/agent/src/index.ts") },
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
const { default: loopbreak } = await load("vinci/extensions/vinci-loopbreak.ts");
const { default: receipt } = await load("vinci/extensions/vinci-receipt.ts");

const closing = "The first attempt is over.";
const resumeCommand = 'vinci -p -c "continue"';
const capLine = `Vinci stopped at the limit of 25 actions in one turn. To resume: ${resumeCommand} (same --session-dir).`;
const noResources = { diagnostics: [] };

async function fixture({ withReceipt = false } = {}) {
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

async function interactive({ inputs, first, after = [] }) {
  const { session, faux, executed } = await fixture();
  await session.bindExtensions({ mode: "tui" });
  faux.setResponses([first, fauxAssistantMessage(closing), ...after]);
  const timeline = [];
  let submitted = false;
  let submission;
  // This is the same prompt/steer call the terminal makes from the editor while streaming.
  const unsubscribe = session.agent.subscribe(async (event) => {
    if (event.type === "agent_start" || event.type === "agent_end") timeline.push(event.type);
    if (event.type === "message_start" && event.message.role === "user") {
      timeline.push(event.message.content[0].text);
    }
    if (!submitted && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      submitted = true;
      submission = (async () => {
        assert.ok(session.isStreaming, "submission occurs while the assistant streams its answer");
        for (const input of inputs) await session.prompt(input, { streamingBehavior: "steer" });
      })();
      await submission;
    }
  });
  try {
    await session.prompt("Write the requested files.");
    assert.ok(submitted, "the closing answer reached its streaming delta");
    await submission;
    return { timeline, executed };
  } finally {
    unsubscribe();
    session.dispose();
  }
}

async function headless(mode) {
  const { session, faux, executed } = await fixture({ withReceipt: true });
  faux.setResponses([exhaust(), fauxAssistantMessage(closing)]);
  const runtime = { session, setRebindSession() {}, async dispose() { session.dispose(); } };
  const stdout = [];
  const stderr = [];
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  process.stdout.write = (chunk, callback) => { stdout.push(String(chunk)); callback?.(); return true; };
  process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
  try {
    const exitCode = await runPrintMode(runtime, { mode, initialMessage: "Write all 26 requested files." });
    assert.equal(executed.length, 25, "the 26th write was refused");
    assert.equal(exitCode, 3, "the production receipt and print mode return exit 3");
    return { stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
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
    const events = stdout.trim().split("\n").map(JSON.parse);
    const marked = events.filter((event) => event.vinciActionLimit !== undefined);
    assert.deepEqual(marked.map(({ type, vinciActionLimit }) => [type, vinciActionLimit]),
      [["agent_end", { limit: 25, resumeCommand }]], "one terminal JSON event carries the action limit and recovery command");
    assert.equal(stderr, `${capLine}\n`, "JSON mode has the same single stderr diagnostic");
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
