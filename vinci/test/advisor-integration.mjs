// Vinci Code — advisor input-contract regression tests. No provider calls.
import assert from "node:assert";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createJiti } from "jiti/static";

const here = dirname(fileURLToPath(import.meta.url));
const loader = createJiti(import.meta.url, { moduleCache: false, tryNative: false });
const extension = await loader.import(resolve(here, "../extensions/vinci-advisor.ts"), { default: false });

let advisor;
extension.default({
  registerTool(tool) {
    if (tool.name === "advisor") advisor = tool;
  },
});
assert.ok(advisor, "advisor tool must register");

let authLookups = 0;
const ctx = {
  model: { id: "forte", provider: "vinci" },
  modelRegistry: {
    async getApiKeyAndHeaders() {
      authLookups++;
      throw new Error("invalid advisor input must be rejected before auth or provider access");
    },
  },
};

const literalDiff = await advisor.execute(
  "advisor-1",
  { question: "Review this PR", context: "$(cd project && git diff origin/main...HEAD)" },
  undefined,
  undefined,
  ctx,
);
assert.equal(literalDiff.isError, true);
assert.equal(literalDiff.details.reviewed, false);
assert.match(literalDiff.content[0].text, /did not review/i);
assert.match(literalDiff.content[0].text, /actual content/i);
assert.equal(authLookups, 0);

const literalQuestion = await advisor.execute(
  "advisor-2",
  { question: "Review $(git diff)" },
  undefined,
  undefined,
  ctx,
);
assert.equal(literalQuestion.isError, true);
assert.equal(literalQuestion.details.reviewed, false);
assert.equal(authLookups, 0);

console.log("advisor-integration: 2/2 passed");

// Error-shaped completion results must classify as failures, never as valid verdicts.
const { classifyCompletionResult } = await loader.import(
	resolve(here, "../../packages/ai/src/utils/completion-status.ts"),
	{ default: false },
);
const base = { role: "assistant", api: "t", provider: "t", model: "t", timestamp: 0 };
assert.equal(classifyCompletionResult({ ...base, stopReason: "stop", content: [] }).ok, false);
assert.equal(
	classifyCompletionResult({ ...base, stopReason: "stop", content: [{ type: "text", text: "  \n" }] }).ok,
	false,
);
const errored = classifyCompletionResult({ ...base, stopReason: "error", errorMessage: "boom", content: [] });
assert.equal(errored.ok, false);
assert.equal(errored.error, "boom");
const good = classifyCompletionResult({ ...base, stopReason: "stop", content: [{ type: "text", text: "verdict" }] });
assert.equal(good.ok, true);
assert.equal(good.text, "verdict");

console.log("advisor-integration: completion-status 4/4 passed");

const strongerFaux = registerFauxProvider({
	api: "faux:advisor-empty",
	provider: "faux-advisor-empty",
	models: [{ id: "forte" }],
});
try {
	strongerFaux.setResponses([fauxAssistantMessage("  \n")]);
	const stronger = await extension.askStronger(
		{ id: "auto", provider: strongerFaux.getModel("forte").provider },
		{ find: (_provider, id) => id === "forte" ? strongerFaux.getModel("forte") : undefined },
		{ apiKey: "faux-key" },
		"Review this approach",
		"advisor-empty-test",
	);
	assert.deepEqual(stronger, { unavailableClasses: ["forte"] });
	assert.equal(strongerFaux.state.callCount, 1, "deterministic empty output must not retry the same class");
} finally {
	strongerFaux.unregister();
}

console.log("advisor-integration: empty available advisor opinion degradation passed");

// #182: on the DEFAULT "auto" model the old code returned before attempting any escalation, with an
// empty unavailableClasses — so the advisor silently became a self-review and nothing disclosed it.
const autoFaux = registerFauxProvider({
	api: "faux:advisor-auto",
	provider: "faux-advisor-auto",
	models: [{ id: "forte" }],
});
try {
	autoFaux.setResponses([fauxAssistantMessage("Forte's considered opinion.")]);
	const fromAuto = await extension.askStronger(
		{ id: "auto", provider: autoFaux.getModel("forte").provider },
		{ find: (_p, id) => (id === "forte" ? autoFaux.getModel("forte") : undefined) },
		{ apiKey: "faux-key" },
		"Is this approach sound?",
		"advisor-auto-test",
	);
	assert.equal(fromAuto.answer?.text, "Forte's considered opinion.", "Auto must retain its available Forte opinion");
	assert.equal(fromAuto.answer?.model.id, "forte", "the answering class is Forte");
	assert.equal(autoFaux.state.callCount, 1, "Auto obtains one available opinion");
	assert.notEqual(fromAuto.unknownClass, true, "Auto is a known selection");
} finally {
	autoFaux.unregister();
}

// An id that cannot be placed in TIER_ORDER must fail HONEST rather than silently self-reviewing.
const unknown = await extension.askStronger(
	{ id: "some-future-model", provider: "vinci" },
	{ find: () => undefined },
	{ apiKey: "faux-key" },
	"Is this approach sound?",
	"advisor-unknown-test",
);
assert.equal(unknown.answer, undefined, "an unplaceable class yields no stronger answer");
assert.equal(unknown.unknownClass, true, "and it is flagged so the caller can disclose it");

console.log("advisor-integration: Auto obtains an opinion and unknown classes disclose (#182)");

// CLI-155: model ids are not unique. OpenRouter has its own "auto", and the advisor took it for Vinci Auto: it sent the
// customer's OpenRouter key and the reviewed text to Vinci. A key goes only to the provider it belongs to.
{
	const { readFileSync, readdirSync } = await import("node:fs");
	const catalogue = readFileSync(resolve(here, "../../packages/ai/src/providers/openrouter.models.ts"), "utf8");
	assert.match(catalogue, /"auto": \{\s*id: "auto",/, "OpenRouter still has a model with the id auto");

	const received = [];
	const provider = (name, models) => {
		const faux = registerFauxProvider({ api: `faux:advisor-key-${name}`, provider: name, models: models.map((id) => ({ id })) });
		faux.setResponses(Array.from({ length: 6 }, () => (context, options) => {
			received.push({ provider: name, apiKey: options.apiKey, text: JSON.stringify(context.messages) });
			return fauxAssistantMessage(`Opinion from ${name}.`);
		}));
		return faux;
	};
	const vinci = provider("vinci", ["auto", "forte"]);
	const openrouter = provider("openrouter", ["auto", "forte"]);
	const providers = { vinci, openrouter };
	const keys = { vinci: "made-up-vinci-key", openrouter: "made-up-openrouter-key" };
	const ask = async (providerName, id) => {
		received.length = 0;
		const notices = [];
		const result = await advisor.execute("advisor-key", { question: "Is this sound?", context: "SECRET-DIFF" }, undefined, undefined, {
			model: providers[providerName].getModel(id),
			modelRegistry: {
				find: (name, modelId) => providers[name]?.getModel(modelId),
				getApiKeyAndHeaders: async (model) => ({ ok: true, apiKey: keys[model.provider] }),
			},
			sessionManager: { getSessionId: () => "advisor-key-test" },
			hasUI: true,
			ui: { notify: (message) => notices.push(message) },
		});
		return { text: result.content[0].text, details: result.details, notices };
	};
	try {
		for (const id of ["auto", "forte"]) {
			const own = await ask("openrouter", id);
			assert.deepEqual(received.map((call) => call.provider), ["openrouter"], `openrouter/${id}: nothing may go to Vinci`);
			assert.equal(received[0].apiKey, keys.openrouter);
			assert.match(own.text, /self-review/, `openrouter/${id}: the answer says it is a self-review`);
			assert.match(own.text, /Opinion from openrouter\./);
			assert.equal(own.details.reviewed, true);
		}
		// Positive control: with Vinci Auto and its own key, Forte still answers.
		const auto = await ask("vinci", "auto");
		assert.deepEqual(received.map((call) => [call.provider, call.apiKey]), [["vinci", keys.vinci]]);
		assert.match(auto.text, /forte advises:/i);
		assert.match(received[0].text, /SECRET-DIFF/, "the reviewed text does travel with the call");
	} finally {
		vinci.unregister();
		openrouter.unregister();
	}

	// The same lookup is in four more tools, where no class above Forte exists today. They must keep to the one checked way.
	const classes = await loader.import(resolve(here, "../extensions/lib/vinci-class.ts"), { default: false });
	const registry = { find: (name, id) => ({ provider: name, id }) };
	assert.equal(classes.vinciClassForCurrentKey(registry, { provider: "openrouter" }, "forte"), undefined);
	assert.deepEqual(classes.vinciClassForCurrentKey(registry, { provider: "vinci" }, "forte"), { provider: "vinci", id: "forte" });
	const directory = resolve(here, "../extensions");
	const unchecked = readdirSync(directory, { recursive: true })
		.filter((file) => file.endsWith(".ts") && file !== "lib/vinci-class.ts")
		.filter((file) => /\.find\(\s*["'`]vinci["'`]/.test(readFileSync(resolve(directory, file), "utf8")));
	assert.deepEqual(unchecked, [], "a Vinci model is looked up without the key's provider being checked");
	console.log("advisor-integration: a key goes only to its own provider (CLI-155)");
}
