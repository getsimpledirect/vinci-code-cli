// CLI-157: a command sent to a shell as text, or held in a variable, gets the same questions as the command itself.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard from "../../../../../vinci/extensions/vinci-guard.ts";

const RISKY = "Vinci — confirm a risky command";
const CHECKPOINT = "Vinci — save a git checkpoint?";
const CREDENTIALS = "Vinci — expose credentials to this session?";

// The linter takes a plain string with a braced variable for a forgotten template.
const OPEN = "$".concat("{");

let root = "";
let project = "";

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "vinci-157-")));
	project = join(root, "project");
	mkdirSync(project);
	mkdirSync(join(project, ".github"));
	mkdirSync(join(project, "Sources"));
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
		sessionManager: { getSessionId: () => "s157", getBranch: () => [] },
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

describe("CLI-157: commands a shell gets in another way", () => {
	it.each([
		"echo 'git reset --hard' | sh",
		'printf "git reset --hard\\n" | bash',
		"echo 'git reset --hard' | bash -s",
		"echo 'git reset --hard' | sudo sh",
		'bash <<< "git reset --hard"',
		"bash <<EOF\ngit reset --hard\nEOF",
		"sh -x <<'EOF'\necho start\nrm -rf src\nEOF",
		"cat <<EOF | sh\nrm -rf src\nEOF",
		"source /dev/stdin <<< 'rm -rf src'",
		"g=git; $g reset --hard",
		`g=git && ${OPEN}g} reset --hard`,
		"export g=git; $g checkout .",
		"m=--hard; git reset $m",
		`${OPEN}G:-git} reset --hard`,
		"$GIT reset --hard",
		`git${OPEN}IFS}reset --hard`,
		"alias g=git\ng reset --hard",
		"r=rm; $r -rf src",
		"d=src; rm -rf $d",
		"git reset$IFS--hard",
		'o="reset --hard"; git $o',
		"f() { rm -rf src; }; f",
		"function f { git reset --hard; }; f",
		"for d in src dist; do rm -rf $d; done",
		"for m in --soft --hard; do git reset $m; done",
		"parallel git checkout ::: .",
	])("asks before losing work, and a yes lets it run: %s", async (command) => {
		expect((await run(command)).ran).toBe(false);
		const allowed = await run(command, "Yes, run it");
		expect(allowed).toMatchObject({ ran: true, asked: [RISKY] });
	});

	it.each([
		"echo 'git commit -m x' | sh",
		'bash <<< "git commit -m x"',
		"bash <<EOF\ngit commit -m x\nEOF",
		"g=git; $g commit -m x",
		`${OPEN}G:-git} commit -m x`,
		"git$IFS commit -m x",
		"alias g=git\ng commit -m x",
		"git commit$IFS-m$IFS x",
		"f(){ git commit -m x; }; f",
		"f () { git commit -m x; }; f",
		"function gc { git commit -m x; }; gc",
		"function gc() { git commit -m x; }; gc",
		"f() { npm test; git commit -m x; }; f",
		"find . -name a.ts -exec git commit -m x \\;",
		"find . -name a.ts -exec sh -c 'git commit -m x' \\;",
		"parallel git commit -m ::: x",
	])("asks before a commit nobody asked for: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: false, asked: [CHECKPOINT] });
		expect(await run(command, "Yes, allow it")).toMatchObject({ ran: true, asked: [CHECKPOINT] });
	});

	it("also asks about secrets when the committed file is not known beforehand", async () => {
		const command = "find . -name a.ts -exec git commit -m x {} \\;";
		expect(await run(command)).toMatchObject({ ran: false, asked: [CHECKPOINT] });
		const allowed = await run(command, "Yes, allow it");
		expect(allowed).toMatchObject({ ran: true, asked: [CHECKPOINT, "Vinci — put secrets into git?"] });
	});

	it.each([
		"f=.env; cat $f",
		"echo 'cat .env' | sh",
		"bash <<< 'cat api/.env'",
		"for f in a.ts .env; do cat $f; done",
		"f() { cat .env; }; f",
	])("asks before a credential read: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: false, asked: [CREDENTIALS] });
	});

	it("a value that doubles again and again costs no time and hides nothing after it", async () => {
		const doubled = `a=xxxxxxxx; ${"a=$a$a; ".repeat(40)}`;
		const start = performance.now();
		expect(await run(`${doubled}echo $a`)).toMatchObject({ ran: true, asked: [] });
		expect(await run(`${doubled}ls ${"$a ".repeat(300)}`)).toMatchObject({ ran: true, asked: [] });
		expect(await run(`${doubled}g=git; $g reset --hard`)).toMatchObject({ ran: false, asked: [RISKY] });
		expect(performance.now() - start).toBeLessThan(2000);
	});

	it("reads a loop whose name is no name, and many loops cost no time", async () => {
		expect(await run("for [ in a; do cat .env; done")).toMatchObject({ ran: false, asked: [CREDENTIALS] });
		const loops = Array.from({ length: 1500 }, (_, at) => `for v${at} in a; do ls $v${at}; done`).join("; ");
		const start = performance.now();
		expect(await run(`${loops}; for f in a.ts .env; do cat $f; done`)).toMatchObject({
			ran: false,
			asked: [CREDENTIALS],
		});
		expect(performance.now() - start).toBeLessThan(2000);
	});

	it("never runs a delete of the home folder sent to a shell", async () => {
		for (const command of ["echo 'rm -rf ~' | sh", "bash <<< 'rm -rf ~'", "r=rm; $r -rf ~"]) {
			const result = await run(command, "Yes, run it");
			expect(result, command).toMatchObject({ ran: false, asked: [] });
			expect(result.reason, command).toMatch(/refuses to run this/);
		}
	});

	it.each([
		"echo 'npm test' | sh",
		"bash <<EOF\nnpm test\nEOF",
		"echo 'git reset --hard'",
		"echo 'git reset --hard' | grep reset",
		"echo 'git reset --hard' | sh -c 'cat'",
		"echo 'git reset --hard' | bash check.sh",
		"echo 'git reset --hard' || sh",
		'm="npm test"; echo "$m"',
		'x=1; echo "git reset --hard $x"',
		"f=a.ts; cat $f",
		"d=src; ls $d",
		"for f in a.ts; do cat $f; done",
		"for f in a.ts b.ts; do echo git reset --hard $f; done",
		"f() { npm test; }; f",
		'm="git reset the counter"; grep -n "$m" a.ts',
		"find . -name '*.ts' -exec grep -n reset {} +",
		"parallel echo ::: git commit",
		"$NPM test",
		"g=git; $g status",
		"TARGET=$(uname); make $TARGET",
		"node check.js $GITHUB_REF add",
	])("runs with no question: %s", async (command) => {
		expect(await run(command)).toMatchObject({ ran: true, asked: [] });
	});
});
