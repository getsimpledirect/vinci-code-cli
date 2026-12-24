import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel, type Model } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, test, vi } from "vitest";
import receipt from "../../../vinci/extensions/vinci-receipt.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { vinciMaskSecrets, vinciRememberKey } from "../src/core/vinci-mask-secrets.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

// [vinci] CLI-147. Made up: no provider accepts it.
const KEY = `sk-proj-${"Ab3dEf6hJk9mNp2qRs5t".repeat(2)}`;

const BODY = "Ab3dEf6hJk9mNp2qRs5t".repeat(2);
const HELD_KEYS = Symbol.for("vinci.mask.heldKeys");

afterEach(() => {
	delete (globalThis as { [HELD_KEYS]?: unknown })[HELD_KEYS];
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** A real request, through the SDK, to a local server that answers 400 and repeats the key it was sent. */
async function runAgainstEchoServer(
	mode: "text" | "json",
	key = KEY,
	say = (sent: string) => `bad header Authorization: Bearer ${sent}`,
) {
	let received = "";
	const server = createServer((request, response) => {
		received = String(request.headers.authorization);
		response.writeHead(400, { "content-type": "application/json" });
		response.end(
			JSON.stringify({ error: { message: say(received.replace(/^Bearer /, "")), code: "bad_header" } }),
		);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const directory = mkdtempSync(join(tmpdir(), "provider-error-mask-"));
	const model = {
		...getModel("openai", "gpt-4o-mini")!,
		api: "openai-completions",
		provider: "custom",
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
	} as Model<"openai-completions">;
	const authStorage = AuthStorage.inMemory();
	authStorage.setRuntimeApiKey(model.provider, key);
	const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
	const { session } = await createAgentSession({
		model,
		authStorage,
		noTools: "all",
		sessionManager,
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
		cwd: directory,
		modelRegistry: ModelRegistry.inMemory(authStorage),
		resourceLoader: createTestResourceLoader({
			extensionsResult: await createTestExtensionsResult([receipt], directory),
		}),
	});
	const events: string[] = [];
	session.subscribe((event) => events.push(JSON.stringify(event)));
	const stdout: string[] = [];
	const stderr: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCallback, callback) => {
		stdout.push(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		done?.();
		return true;
	});
	vi.spyOn(console, "error").mockImplementation((...values) => void stderr.push(values.join(" ")));
	const runtime = { session, setRebindSession: () => {}, dispose: async () => session.dispose() };
	try {
		const exitCode = await runPrintMode(runtime as unknown as AgentSessionRuntime, { mode, messages: ["hi"] });
		const file = readFileSync(sessionManager.getSessionFile()!, "utf8");
		const outcome = file
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.find((entry) => entry.customType === "vinci-task-outcome")?.data;
		return { exitCode, received, stdout: stdout.join(""), stderr: stderr.join("\n"), events, file, outcome };
	} finally {
		await new Promise((done) => server.close(done));
	}
}

for (const mode of ["text", "json"] as const) {
	test(`${mode}: a key the provider repeats is in neither stderr, stdout, the session nor the receipt`, async () => {
		vi.stubEnv("VINCI_CODE", "1");
		const run = await runAgainstEchoServer(mode);
		expect(run.received).toBe(`Bearer ${KEY}`); // the server really had the key to repeat
		expect(run.exitCode).toBe(1);
		expect(run.stderr).toContain("bad header Authorization: Bearer ");
		expect(run.outcome.state).toBe("BLOCKED");
		expect(run.outcome.reason).toContain("bad header Authorization: Bearer ");
		expect(run.file).toContain("bad header Authorization: Bearer ");
		const part = KEY.slice(0, 14);
		expect(run.stderr).not.toContain(part);
		expect(run.outcome.reason).not.toContain(part);
		expect(run.file).not.toContain(part);
		expect(run.stdout).not.toContain(part);
		expect(run.events.join("\n")).not.toContain(part);
	});
}

// Each wording a provider might use, with a key format the masker knows and with one that has no format at all.
const WORDINGS: Array<(sent: string) => string> = [
	(sent) => `bad header Authorization: Bearer ${sent}`,
	(sent) => `Incorrect API key provided: ${sent}.`,
	(sent) => `Invalid API key: ${sent}`,
	(sent) => `{"error":{"message":"key ${sent} is not allowed"}}`,
	(sent) => `request to https://api.example.com/v1?key=${sent} failed`,
];
for (const prefix of ["sk-svcacct-", "sk-admin-", "xai-", ""]) {
	test.each(WORDINGS.map((say) => [say("…"), say] as const))(`${prefix || "no prefix"}: %s`, async (_label, say) => {
		vi.stubEnv("VINCI_CODE", "1");
		const run = await runAgainstEchoServer("text", prefix + BODY, say);
		expect(run.received).toBe(`Bearer ${prefix}${BODY}`);
		expect(run.outcome.state).toBe("BLOCKED");
		expect(run.outcome.reason).toMatch(/redacted|vinci-secret/);
		for (const written of [run.stderr, run.stdout, run.file, run.events.join("\n")]) {
			expect(written).not.toContain(BODY.slice(0, 14));
		}
	});
}

test("the new key formats are masked without being the session's own key", () => {
	for (const prefix of ["sk-svcacct-", "sk-admin-", "xai-"]) {
		expect(vinciMaskSecrets(`see ${prefix}${BODY} here`)).toBe(`see ${prefix.slice(0, 4)}…‹redacted› here`);
	}
	expect(vinciMaskSecrets(`see ${BODY} here`)).toBe(`see ${BODY} here`); // control: only the exact held key
});

test("both key lookups, and a key sent in a custom header, are remembered", async () => {
	vi.stubEnv("VINCI_CODE", "1");
	const headerKey = `h${BODY}`;
	const authStorage = AuthStorage.inMemory();
	authStorage.setRuntimeApiKey("custom", BODY);
	const registry = ModelRegistry.inMemory(authStorage);
	expect(await registry.getApiKeyForProvider("custom")).toBe(BODY);
	expect(vinciMaskSecrets(`see ${BODY} here`)).toBe("see Ab3d…‹redacted› here");
	const model = { ...getModel("openai", "gpt-4o-mini")!, provider: "custom", headers: { "x-api-key": headerKey } };
	expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({ ok: true, headers: { "x-api-key": headerKey } });
	expect(vinciMaskSecrets(`see ${headerKey} here`)).toBe("see hAb3…‹redacted› here");
});

test("a stand-in key for a local server stays an ordinary word", () => {
	for (const word of ["ollama", "not-needed", "local-model-server-key", ""]) vinciRememberKey(word);
	const text = "ollama is not-needed by local-model-server-key";
	expect(vinciMaskSecrets(text)).toBe(text);
	vinciRememberKey(`Bearer ${BODY}`);
	expect(vinciMaskSecrets(`see ${BODY} here`)).toBe("see Ab3d…‹redacted› here");
});

test("the words after the error code invalid_api_key stay readable, a key there does not", () => {
	for (const text of ["invalid_api_key: Connection error.", "401 invalid_api_key: Incorrect API key provided"]) {
		expect(vinciMaskSecrets(text)).toBe(text);
	}
	for (const [text, value] of [
		[`invalid_api_key: ${KEY} was refused`, KEY],
		["invalid_api_key: hunter2abc was refused", "hunter2abc"],
		["invalid_api_key: Abcdefgh", "Abcdefgh"], // may be the start of a longer value
		["my_invalid_api_key: Abcdefgh is set", "Abcdefgh"],
		["api_key: Abcdefgh is set", "Abcdefgh"],
		["password: Connection error", "Connection"],
	]) {
		expect(vinciMaskSecrets(text), text).not.toContain(value);
	}
});

test("print masks a thrown error too", async () => {
	vi.stubEnv("VINCI_CODE", "1");
	const stderr: string[] = [];
	vi.spyOn(console, "error").mockImplementation((...values) => void stderr.push(values.join(" ")));
	const session = {
		sessionManager: { getHeader: () => undefined },
		agent: { waitForIdle: async () => {} },
		state: { messages: [] },
		bindExtensions: async () => {},
		subscribe: () => () => {},
		prompt: async () => {
			throw new Error(`Summarization failed: 400 Authorization: Bearer ${KEY}`);
		},
	};
	const runtime = { session, setRebindSession: () => {}, dispose: async () => {} };
	expect(await runPrintMode(runtime as unknown as AgentSessionRuntime, { mode: "text", messages: ["hi"] })).toBe(1);
	expect(stderr.join("\n")).toContain("Summarization failed: 400 Authorization: Bearer ");
	expect(stderr.join("\n")).not.toContain(KEY.slice(0, 14));
});
