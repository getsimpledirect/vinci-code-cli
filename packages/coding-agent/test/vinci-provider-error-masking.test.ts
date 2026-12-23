import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { getModel, type Model } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, test, vi } from "vitest";
import receipt from "../../../vinci/extensions/vinci-receipt.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

// [vinci] CLI-147. Made up: no provider accepts it.
const KEY = `sk-proj-${"Ab3dEf6hJk9mNp2qRs5t".repeat(2)}`;

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** A real request to a local server that answers 400 and repeats the Authorization header. */
async function runAgainstEchoServer(mode: "text" | "json") {
	let received = "";
	const server = createServer((request, response) => {
		received = String(request.headers.authorization);
		response.writeHead(400, { "content-type": "application/json" });
		response.end(JSON.stringify({ error: { message: `bad header Authorization: ${received}`, code: "bad_header" } }));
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
	authStorage.setRuntimeApiKey(model.provider, KEY);
	const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: "Offline", tools: [] }, getApiKey: () => KEY }),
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
