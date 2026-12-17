// CLI-120: Count actual launcher requests across the gateway's two timeout paths.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../bin/vinci", import.meta.url));
const timeout = {
	message: "The request exceeded the 120 second limit. Use a shorter max_tokens or retry later.",
	type: "api_error",
	code: "timeout",
};
const chunk = { id: "chatcmpl-test", choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] };

for (const [name, status, error, expected] of [
	["coded stream timeout", 200, timeout, 1],
	["coded HTTP 504", 504, timeout, 1],
	["uncoded stream error", 200, { message: "The service is temporarily unavailable." }, 4],
	["uncoded HTTP 504", 504, { message: "Gateway Timeout" }, 4],
]) {
	let requests = 0;
	const server = createServer((req, res) => {
		req.resume();
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404).end();
			return;
		}
		requests++;
		const body = JSON.stringify({ error });
		if (status === 504) {
			res.writeHead(status, { "content-type": "application/json" }).end(body);
			return;
		}
		res.writeHead(status, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify(chunk)}\n\n`);
		res.end(`data: ${body}\n\n`);
	});

	const home = await mkdtemp(join(tmpdir(), "vinci-cli-120-"));
	try {
		const profile = join(home, "profile");
		await mkdir(profile);
		await writeFile(join(profile, "settings.json"), JSON.stringify({ retry: { baseDelayMs: 50 } }));
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const child = spawn(launcher, ["-p", "Say hello."], {
			cwd: home,
			stdio: ["ignore", "ignore", "pipe"],
			timeout: 90_000,
			killSignal: "SIGTERM",
			env: {
				PATH: process.env.PATH,
				HOME: home,
				TMPDIR: home,
				VINCI_CODING_AGENT_DIR: profile,
				PI_CODING_AGENT_DIR: profile,
				PI_OFFLINE: "1",
				VINCI_TOOL_BOOTSTRAP: "0",
				VINCI_UPDATE_DISABLED: "1",
				VINCI_NO_BOOTSTRAP_HEAL: "1",
				VINCI_NO_RESUME: "1",
				VINCI_NO_SANDBOX: "1",
				VINCI_NO_VERIFY: "1",
				VINCI_API_KEY: "cli120-fixture-not-a-key",
				VINCI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
				NO_COLOR: "1",
				TERM: "dumb",
			},
		});
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (data) => {
			stderr += data;
		});
		const [code, signal] = await once(child, "close");
		assert.equal(child.killed, false, `${name} exceeded 90 seconds\n${stderr}`);
		assert.equal(code, 1, `${name} expected a request error, got ${signal ?? code}\n${stderr}`);
		assert.equal(requests, expected, `${name} expected ${expected} POSTs, got ${requests}\n${stderr}`);
		console.log(`${name} made ${requests} chat completion request(s)`);
	} finally {
		server.close();
		server.closeAllConnections();
		await rm(home, { recursive: true, force: true });
	}
}
