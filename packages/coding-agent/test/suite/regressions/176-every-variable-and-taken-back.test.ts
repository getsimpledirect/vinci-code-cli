// CLI-176: more ways to print every variable, and a `--staged` or `--cached` that is taken back.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";

const CREDENTIALS = "Vinci — expose credentials to this session?";

let root = "";
let project = "";

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "vinci-176-")));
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
		sessionManager: { getSessionId: () => "s176", getBranch: () => [] },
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

const RISKY = "Vinci — confirm a risky command";

describe("CLI-176", () => {
	it.each([
		"node -p 'process?.env'",
		"node -e 'import(\"process\").then(p=>console.log(p.env))'",
		"node -p 'require(\"process\").env'",
		"python3 -c 'from os import environ as e;print(e)'",
		"php -r 'print_r($_SERVER);'",
		"find . -maxdepth 0 -exec printenv \\;",
		"find . -maxdepth 0 -exec env \\;",
		"env find . -exec printenv \\;",
		"parallel printenv ::: a",
		"jq -n env",
		"env jq -n '$ENV'",
		"jq -n '\"\\(env)\"'",
		"Rscript -e 'Sys.getenv()'",
		"pwsh -c 'gci env:'",
		"pwsh -Command 'Get-ChildItem Env:* | Format-Table'",
		"docker compose config",
		"docker compose -f compose.yml --profile dev config --format json",
		"docker-compose config",
		"docker --context a compose convert",
		"pwsh -Command Get-ChildItem Env:",
		"pwsh -NoProfile -c gci env:",
		'jq -r \'"\\(.a): " + (env|tostring) + "x"\' a.json',
	])("asks before every variable is printed: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: false, asked: [CREDENTIALS] });
		expect(await run(command, "Yes, allow it")).toMatchObject({ ran: true, asked: [CREDENTIALS] });
	});

	it.each(["git restore --staged --no-staged a.ts", "git rm -f --cached --no-cached a.ts"])(
		"asks before changes are lost: %s",
		async (command) => {
			expect(await run(command)).toMatchObject({ ran: false, asked: [RISKY] });
		},
	);

	it.each([
		"node -p 'process?.env?.PORT'",
		"node -e 'import(\"process\").then(p=>console.log(p.env.PORT))'",
		'python3 -c \'from os import environ as e;print(e["PORT"], e.get("HOST"))\'',
		"php -r 'echo $_SERVER[\"argv\"][0];'",
		"find . -name '*.ts' -exec grep -n env {} +",
		"jq '.env' a.json",
		"jq '{env, name}' a.json",
		"jq '{env: .x}' a.json",
		"jq --arg env prod '.[$env]' a.json",
		"jq '.[] | select(.name==\"my env\")' a.json",
		"jq -n '$ENV.PORT'",
		"jq -n 'env.PORT'",
		"jq '.compilerOptions' env.json",
		"Rscript -e 'Sys.getenv(\"PORT\")'",
		"pwsh -c 'gci env:PORT'",
		"pwsh -c '$env:PORT'",
		"git restore --staged a.ts",
		"git rm --cached a.ts",
		"jq '.scripts | keys' package.json",
		"jq '.my-env' a.json",
		"jq 'keys | map(select(startswith(\"env\")))' a.json",
		"find . -name '*.ts' -exec env {} \\;",
		"parallel env ::: a",
		"find . -name '*.ts' -exec node --check {} \\;",
		"docker compose config --services",
		"docker compose config -q",
		"docker compose up config",
		"docker compose -f config up",
		"docker compose ps",
		"docker config ls",
		"pwsh -c gci env:PORT",
		"python3 -c 'from os import environ as e;print(\"A\" in e)'",
		"jq -r '\"\\(.a): \" + .env' a.json",
	])("runs with no question: %s", async (command) => {
		expect(await run(command)).toEqual({ ran: true, asked: [], reason: "" });
	});

	// Over 128 KB a command is refused before its code is read, so these stay under it.
	it.each([
		["node", `node -e '${'import("process");'.repeat(6000)}'`],
		["python", `python3 -c 'import os${" ".repeat(60_000)}; x = "environ as${" ".repeat(60_000)}"'`],
		["jq", `jq '{${" ".repeat(60_000)}env,${"env,".repeat(12_000)}a}' a.json`],
		["python, a new name", `python3 -c 'from os import environ as e; import ${"e,".repeat(60_000)}e'`],
		["jq, one long text", `jq '"${'\\\\"'.repeat(30_000)}"' a.json`],
	])("reads very long code quickly: %s", async (_name, command) => {
		const started = Date.now();
		expect((await run(command, "Yes, allow it")).ran).toBe(true);
		expect(Date.now() - started).toBeLessThan(2000);
	});
});
