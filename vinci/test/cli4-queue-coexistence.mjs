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
const { default: loopbreak } = await load("vinci/extensions/vinci-loopbreak.ts");

const initial = "Write the requested files.";
const preparing = "Check the request before queuing another message.";
const nested = "Keep the filenames short.";
const held = "List the new files afterward.";
const fresh = "continue";

async function withPausedReply(exercise, { capped = true } = {}) {
  const cwd = mkdtempSync(join(scratch, "task-"));
  const faux = createFauxCore({});
  const runtime = createExtensionRuntime();
  const bus = createEventBus();
  const extensions = [];
  const preflightReady = Promise.withResolvers();
  const releasePreflight = Promise.withResolvers();
  if (capped) {
    extensions.push(await loadExtensionFromFactory(loopbreak, cwd, bus, runtime, "loopbreak"));
    extensions.push(await loadExtensionFromFactory((pi) => {
      pi.on("input", async (event) => {
        if (event.text !== preparing) return;
        await session.prompt(nested, { streamingBehavior: "steer", source: "extension" });
        preflightReady.resolve();
        await releasePreflight.promise;
        return { action: "handled" };
      });
    }, cwd, bus, runtime, "slow-input"));
  }

  const agent = new Agent({
    initialState: { model: faux.getModel() },
    streamFn: faux.streamSimple,
    toolExecution: "sequential",
  });
  const session = new AgentSession({
    agent, cwd, sessionManager: SessionManager.inMemory(cwd),
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
    modelRegistry: { hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true }) },
    initialActiveToolNames: capped ? ["write"] : [],
    baseToolsOverride: {
      write: {
        name: "write", label: "write", description: "Simulate writing a file in memory",
        parameters: Type.Object({ path: Type.String(), content: Type.String() }),
        async execute() {
          return { content: [{ type: "text", text: "Recorded" }] };
        },
      },
    },
    resourceLoader: {
      getExtensions: () => ({ extensions, errors: [], runtime }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => undefined,
      getAppendSystemPrompt: () => [],
      extendResources() {},
    },
  });
  await session.bindExtensions({ mode: "tui" });

  const responses = [];
  if (capped) {
    const writes = Array.from({ length: 26 }, (_, index) =>
      fauxToolCall("write", { path: `file-${index + 1}.txt`, content: "fixture" }, { id: `write-${index + 1}` }));
    responses.push(fauxAssistantMessage(writes, { stopReason: "toolUse" }));
  }
  responses.push(fauxAssistantMessage("Here is the status."));
  // Allow the ordinary queues and any retained continue to drain through the real agent.
  for (let i = 0; i < 3; i++) responses.push(fauxAssistantMessage("Here is the requested follow-up."));
  faux.setResponses(responses);

  const replyStarted = Promise.withResolvers();
  const releaseReply = Promise.withResolvers();
  const delivered = [];
  const unsubscribeAgent = agent.subscribe((event) => {
    if (event.type === "message_start" && event.message.role === "user") {
      delivered.push(event.message.content[0].text);
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      replyStarted.resolve();
      return releaseReply.promise;
    }
  });
  const updates = [];
  const unsubscribeSession = session.subscribe((event) => {
    if (event.type === "queue_update") updates.push(event);
  });
  const turn = session.prompt(initial);
  const preflights = [];
  try {
    await Promise.race([
      replyStarted.promise,
      turn.then(() => assert.fail("the initial run ended before the assistant reply streamed")),
    ]);
    if (capped) {
      await session.prompt(fresh, { streamingBehavior: "steer" });
      // Submit from outside the input hook so this follow-up waits behind the active preflight.
      const slow = session.prompt(preparing, { streamingBehavior: "steer" });
      preflights.push(slow);
      await Promise.race([
        preflightReady.promise,
        slow.then(() => assert.fail("the slow input finished before its nested steer was ready")),
      ]);
      preflights.push(session.prompt(held, { streamingBehavior: "followUp" }));
    }
    await exercise(session, updates);
  } finally {
    releasePreflight.resolve();
    try {
      await Promise.all(preflights);
    } finally {
      releaseReply.resolve();
      try {
        await turn;
      } finally {
        unsubscribeSession();
        unsubscribeAgent();
        session.dispose();
      }
    }
  }
  return delivered;
}

let failures = 0;
async function check(name, run) {
  try {
    await run();
    console.log(`ok ${name}`);
  } catch (error) {
    failures++;
    console.log(`not ok ${name} - ${error.code ?? error.name}: ${error.message.split("\n")[0]}`);
  }
}

try {
  await check("C1 follow-up getter lists held and Vinci entries once", () =>
    withPausedReply((session) => {
      assert.deepEqual(session.getFollowUpMessages(), [held, fresh],
        "getFollowUpMessages lists the held follow-up and the Vinci follow-up exactly once each");
    }));

  await check("C2 pending message count includes the Vinci entry once", () =>
    withPausedReply((session) => {
      assert.equal(session.pendingMessageCount, 3,
        "pendingMessageCount is 3 for one nested steer, one held follow-up, and one Vinci follow-up");
    }));

  await check("C3 latest queue update lists the Vinci entry once", () =>
    withPausedReply((_session, updates) => {
      assert.deepEqual(updates.at(-1)?.followUp, [held, fresh],
        "the latest queue_update followUp lists the held follow-up and the Vinci follow-up exactly once each");
    }));

  const clearModes = [
    ["C4", false, false, [held, fresh]],
    ["C5", true, false, [held]],
    ["C6", false, true, [held]],
    ["C7", true, true, [held]],
  ];
  for (const [row, keep, aborting, snapshotFollowUp] of clearModes) {
    await check(`${row} clearQueue(${keep}, ${aborting})`, async () => {
      const delivered = await withPausedReply((session) => {
        assert.deepEqual(session.clearQueue(keep, aborting), { steering: [nested], followUp: snapshotFollowUp },
          "clearQueue returns the mode's snapshot of nested, held, and Vinci entries");
        assert.deepEqual(session.getSteeringMessages(), [],
          "clearQueue removes the nested steer from the visible queue");
        assert.ok(!session.getFollowUpMessages().includes(held),
          "clearQueue removes the held preflight follow-up from the visible queue");
        assert.deepEqual(session.getFollowUpMessages(), keep ? [fresh] : [],
          `clearQueue with keep=${keep} ${keep ? "retains" : "clears"} the Vinci fresh follow-up`);
      });
      assert.ok(!delivered.includes(held),
        "clearQueue cancels the held preflight follow-up before it reaches the agent");
      assert.ok(!delivered.includes(nested),
        "clearQueue cancels the nested steer before it reaches the agent");
    });
  }

  await check("P ordinary steering and follow-up queue and drain", async () => {
    const steer = "Add one detail.";
    const followUp = "Give a short example.";
    const delivered = await withPausedReply(async (session, updates) => {
      await session.prompt(steer, { streamingBehavior: "steer" });
      await session.prompt(followUp, { streamingBehavior: "followUp" });
      assert.deepEqual(updates.at(-1), { type: "queue_update", steering: [steer], followUp: [followUp] },
        "the plain run shows one ordinary steer and one ordinary follow-up");
    }, { capped: false });
    assert.deepEqual(delivered, [initial, steer, followUp], "the ordinary queue delivers both inputs in order");
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
