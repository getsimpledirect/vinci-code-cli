// CLI-174: a dry run that is taken back is a real run, and inline code that reads every variable asks first.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";

const CREDENTIALS = "Vinci — expose credentials to this session?";

let root = "";
let project = "";

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "vinci-174-")));
	project = join(root, "project");
	mkdirSync(project);
	writeFileSync(join(project, "a.ts"), "export const a = 1;\n");
	vi.stubEnv("VINCI_CODE", "1");
	vi.stubEnv("VINCI_HOME", join(root, "home"));
	vi.stubEnv("VINCI_TRUST_FILE", join(root, "trust.json"));
	vi.stubEnv("VINCI_BUILD_NETWORK_FILE", join(root, "network.json"));
	vi.stubEnv("VINCI_UNATTENDED_POLICY", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

/** Runs one command through the guard's own handlers. */
async function run(
	command: string,
	answer: string | ((title: string) => string) = "No, don't",
	hasUI = true,
	request = "",
) {
	const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
	const inputs: Array<(event: unknown, ctx: unknown) => unknown> = [];
	const asked: string[] = [];
	guard({
		on: (name: string, handler: never) => {
			if (name === "tool_call") handlers.push(handler);
			if (name === "input") inputs.push(handler);
		},
		registerCommand() {},
		sendMessage() {},
		appendEntry() {},
	} as never);
	const ctx = {
		cwd: project,
		hasUI,
		sessionManager: { getSessionId: () => "s174", getBranch: () => [] },
		ui: {
			async select(text: string) {
				asked.push(text.split("\n")[0]);
				return typeof answer === "string" ? answer : answer(text);
			},
			notify() {},
			setStatus() {},
			setWidget() {},
		},
	};
	if (request) for (const handler of inputs) await handler({ text: request, source: "interactive" }, ctx);
	for (const handler of handlers) {
		const result = (await handler({ toolName: "bash", toolCallId: "c1", input: { command } }, ctx)) as
			| { block?: boolean; reason?: string }
			| undefined;
		if (result !== undefined) return { ran: !result.block, asked, reason: result.reason ?? "" };
	}
	return { ran: true, asked, reason: "" };
}

const GIT = "Vinci — save a git checkpoint?";
const RISKY = "Vinci — confirm a risky command";

describe("CLI-174: a dry run that is taken back", () => {
	it.each([
		["git clean -fdn --no-dry-run", RISKY],
		["git clean -fdn --no-dry", RISKY],
		["git clean -f --dry-run --no-dry-run src", RISKY],
		["git commit --dry-run --no-dry-run -m x", GIT],
		["git add -n --no-dry-run a.ts", GIT],
		["git add --dry-run --no-dry a.ts", GIT],
	])("asks: %s", async (command, title) => {
		const { ran, asked } = await run(command);
		expect(asked).toEqual([title]);
		expect(ran).toBe(false);
		expect((await run(command, "Yes, allow it")).asked[0]).toBe(title);
	});

	it.each(["git add -A -n --no-dry-run", "git add --all --dry-run --no-dry-run"])(
		"holds a broad add: %s",
		async (command) => {
			expect((await run(command, "Yes, allow it")).ran).toBe(false);
		},
	);

	it.each(["git clean -fdn --no-dry-run", "git add -A -n --no-dry-run", "git commit --dry-run --no-dry-run -m x"])(
		"holds it with no user: %s",
		async (command) => {
			expect((await run(command, "", false)).ran).toBe(false);
		},
	);

	it.each([
		"git clean -fdn",
		"git clean -fd --dry-run",
		"git add -A -n",
		"git add -n -- --no-dry-run",
		"git commit --dry-run",
	])("a plain dry run does not ask: %s", async (command) => {
		expect(await run(command)).toEqual({ ran: true, asked: [], reason: "" });
	});
});

describe("CLI-174: every variable at once", () => {
	it.each([
		"env node -p 'JSON.stringify(process.env, null, 2)'",
		"node -p 'JSON.stringify(process.env, null, 2)'",
		"env node -e 'for (const k in process.env) console.log(k, process.env[k])'",
		"node -e 'const {env}=process; console.log(env)'",
		"node -e 'console.log(process[\"env\"])'",
		"node -e 'console.log({env:process.env})'",
		"env bun -e 'console.log(JSON.stringify(process.env))'",
		"env deno eval 'console.log(Deno.env.toObject())'",
		"env python3 -c 'import os,json; print(json.dumps(dict(os.environ), indent=1))'",
		"env python3 -c 'from os import environ; print(environ.items())'",
		"env ruby -e 'puts ENV.to_a'",
		"env perl -e 'print %ENV'",
		"env php -r 'print_r(getenv());'",
		"env php -r 'print_r($_ENV);'",
		"env awk 'BEGIN{for(k in ENVIRON) print k, ENVIRON[k]}'",
		"env xargs env",
		"env cat /proc/self/environ",
	])("asks: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: false, asked: [CREDENTIALS] });
		expect(await run(command, "Yes, allow it")).toMatchObject({ ran: true, asked: [CREDENTIALS] });
	});

	it.each([
		"env node app.js",
		"env node -e 'console.log(process.env.PORT, process.env?.HOST, process.env[\"A\"])'",
		'node -e \'require("child_process").execSync("npm test",{env:{...process.env,CI:"1"}})\'',
		'env python3 -c \'import os; print(os.environ["PORT"], os.environ.get("HOST"), "CI" in os.environ)\'',
		"python3 -c 'from os import environ; print(environ[\"PORT\"])'",
		'python3 -c \'import subprocess,os; subprocess.run(["npm","test"], env={**os.environ, "CI":"1"})\'',
		'env ruby -e \'puts ENV["PORT"], ENV.fetch("HOST")\'',
		"env perl -e 'print $ENV{PORT}'",
		"php -r 'echo getenv(\"PORT\");'",
		"awk 'BEGIN{print ENVIRON[\"PORT\"]}'",
		"deno eval 'console.log(Deno.env.get(\"PORT\"))'",
		"echo a.ts | xargs cat",
	])("one variable, or none, does not ask: %s", async (command) => {
		expect(await run(command)).toEqual({ ran: true, asked: [], reason: "" });
	});

	// Over 128 KB a command is refused before its code is read, so these stay under it.
	it.each([
		["node", `node -e '{${"env ".repeat(30_000)}}'`],
		["python", `python3 -c 'import ${"a, ".repeat(30_000)}environ'`],
	])("reads very long code quickly: %s", async (_name, command) => {
		const started = Date.now();
		expect(await run(command)).toEqual({ ran: true, asked: [], reason: "" });
		expect(Date.now() - started).toBeLessThan(2000);
	});
});
