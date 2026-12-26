// CLI-158: the credential question also covers a file that is copied, redirected, or read by git or inline code.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";

const CREDENTIALS = "Vinci — expose credentials to this session?";

let root = "";
let project = "";

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "vinci-158-")));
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
		sessionManager: { getSessionId: () => "s158", getBranch: () => [] },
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

describe("CLI-158: credential files read in another way", () => {
	it.each([
		"cp .env /tmp/x",
		"cp -f api/.env notes.txt",
		"mv .env notes.txt",
		"ln -s ../api/.env notes.txt",
		"cp .env* backup.txt",
		"dd if=.env",
		"cat .env{,}",
		"find . -type f -exec cat {} +",
		"ls -a | xargs cat",
		"rg -uuu KEY",
		"rg --no-ignore --hidden KEY",
		"cat .e{n,m}v",
		"cat api/{a.ts,.env}",
		"rg -g .env KEY",
		"rg --glob .env KEY src",
		"for f in .e*; do cat $f; done",
		"dd if=api/.env of=notes.txt",
		"git show HEAD:.env",
		"git show HEAD:api/.env",
		"git -C . show HEAD~2:api/.env",
		"git diff .env",
		"git diff HEAD~1 -- api/.env",
		"git log -p -- .env",
		"git blame .env",
		"git cat-file -p HEAD:.env",
		"git grep KEY -- .env",
		"node -e \"console.log(require('fs').readFileSync('.env','utf8'))\"",
		'node -e "console.log(require(\\"fs\\").readFileSync(\\".env\\",\\"utf8\\"))"',
		"python3 -c \"print(open('api/.env').read())\"",
		"ruby -e \"puts File.read('.env')\"",
		"while read l; do echo $l; done < .env",
		"mapfile a < .env",
		"echo $(<.env)",
		"source .env; echo $API_KEY",
		"set -a; . ./.env; printf '%s' \"$API_KEY\"",
	])("asks, and a yes lets it run: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: false, asked: [CREDENTIALS] });
		expect(await run(command, "Yes, allow it")).toMatchObject({ ran: true, asked: [CREDENTIALS] });
	});

	it.each([
		"cp .env.example .env",
		"cp api/.env.sample api/.env",
		"cp .env .env.backup",
		"cp .env api/",
		"mv .env .env.old",
		"cp a.ts b.ts",
		"dd if=a.ts of=b.ts",
		"cat {a,b}.ts",
		"cat .env.{example,sample}",
		"rg -g '!.env' KEY",
		"rg -g '*.ts' KEY",
		"rg -A 3 '.env' src",
		"grep -rn KEY .",
		"rg --hidden KEY",
		"rg -uuu -g '*.ts' KEY",
		"find . -name '*.ts' -exec cat {} +",
		"find . -type f -exec grep -l KEY {} +",
		"ls | xargs cat",
		"for f in *.ts; do cat $f; done",
		"git show HEAD",
		"git show HEAD:a.ts",
		"git show HEAD:.env.example",
		"git diff",
		"git diff --stat .env",
		"git diff --name-only -- .env",
		"git log -- .env",
		"git status .env",
		"git check-ignore .env",
		"node -e 'console.log(process.env.PORT)'",
		"node -e \"require('./config.json')\"",
		"wc -l < .env",
		"while read l; do echo $l; done < names.txt",
		"source .env && npm run dev",
		"set -a; . ./.env; set +a; npm test",
		"source ./setup.sh; echo $HOME",
	])("runs with no question: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: true, asked: [] });
	});
});
