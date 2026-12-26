import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const installer = resolve(root, "vinci/install.sh");
const shim = resolve(root, "vinci/updater/vinci");
const launcher = resolve(root, "vinci/bin/vinci");
const updater = resolve(root, "vinci/updater/update.mjs");

const tempDirs = [];
function makeTemp(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeFakeBin(scriptBody) {
	const bin = makeTemp("vinci-node-probe-bin-");
	const nodePath = join(bin, "node");
	writeFileSync(nodePath, `#!/bin/sh\n${scriptBody}\n`, "utf8");
	chmodSync(nodePath, 0o755);
	return { bin, nodePath };
}

function makeEmptyBinWithoutNode() {
	const bin = makeTemp("vinci-node-probe-nonode-");
	// Expose minimal POSIX utilities used before the node probe, without exposing node.
	for (const cmd of ["dirname", "basename", "readlink", "cat", "sed", "tr", "head", "tail", "mkdir", "rm", "mktemp", "chmod", "cp", "mv", "sh", "bash"]) {
		const found = spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).stdout.trim();
		if (found) {
			try {
				symlinkSync(found, join(bin, cmd));
			} catch {}
		}
	}
	return bin;
}

function runScript(shell, script, args, { pathDir, home, extraEnv = {} }) {
	return spawnSync(shell, [script, ...args], {
		cwd: root,
		encoding: "utf8",
		timeout: 15_000,
		env: {
			PATH: pathDir,
			HOME: home,
			VINCI_HOME: join(home, ".vinci-code"),
			VINCI_BIN_DIR: join(home, "bin"),
			VINCI_NO_BOOTSTRAP_HEAL: "1",
			VINCI_UPDATE_MANIFEST_URL: "http://127.0.0.1:1/never",
			...extraEnv,
		},
	});
}

const TARGETS = [
	{ name: "install.sh", shell: "sh", script: installer, args: [], stream: "stdout" },
	{ name: "updater/vinci", shell: "sh", script: shim, args: ["--version"], stream: "stderr" },
	{ name: "bin/vinci", shell: "bash", script: launcher, args: ["--mode", "json", "-p", "hi"], stream: "stderr" },
];

describe("CLI-127 before-boot Node runtime capability probe", () => {
	for (const target of TARGETS) {
		it(`${target.name}: refuses missing node with install guidance`, () => {
			const home = makeTemp("vinci-probe-home-");
			const bin = makeEmptyBinWithoutNode();
			const res = runScript(target.shell, target.script, target.args, { pathDir: bin, home });
			assert.equal(res.status, 1);
			const out = res[target.stream];
			assert.match(out, /Node\.js v22\.19 or newer with zstd support/);
			assert.match(out, /https:\/\/nodejs\.org/);
			if (target.stream === "stderr") assert.equal(res.stdout, "");
		});

		it(`${target.name}: refuses Node 23.7.0 lacking zlib.createZstdDecompress without blaming version`, () => {
			const home = makeTemp("vinci-probe-home-");
			const { bin, nodePath } = makeFakeBin('printf "CAPABILITY:zstd:23.7.0"; exit 11');
			const res = runScript(target.shell, target.script, target.args, {
				pathDir: `${bin}:/usr/bin:/bin`,
				home,
			});
			assert.equal(res.status, 1);
			const out = res[target.stream];
			assert.match(out, /Node\.js v23\.7\.0/);
			assert.match(out, new RegExp(nodePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
			assert.match(out, /zlib\.createZstdDecompress/);
			assert.doesNotMatch(out, /needs Node\.js v22\.19 or newer/);
			assert.match(out, /https:\/\/nodejs\.org/);
			if (target.stream === "stderr") assert.equal(res.stdout, "");
		});

		it(`${target.name}: refuses unsupported working Node 20.18.0`, () => {
			const home = makeTemp("vinci-probe-home-");
			const { bin, nodePath } = makeFakeBin('printf "VERSION:20.18.0"; exit 10');
			const res = runScript(target.shell, target.script, target.args, {
				pathDir: `${bin}:/usr/bin:/bin`,
				home,
			});
			assert.equal(res.status, 1);
			const out = res[target.stream];
			assert.match(out, /needs Node\.js v22\.19 or newer/);
			assert.match(out, /found v20\.18\.0/);
			assert.match(out, new RegExp(nodePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
			if (target.stream === "stderr") assert.equal(res.stdout, "");
		});

		it(`${target.name}: distinguishes a broken Node binary (exit 134, secret stderr) from unsupported version`, () => {
			const home = makeTemp("vinci-probe-home-");
			const { bin, nodePath } = makeFakeBin('echo "SECRET_TOKEN=sk-test-should-never-leak dyld: libsimdjson missing" >&2; exit 134');
			const res = runScript(target.shell, target.script, target.args, {
				pathDir: `${bin}:/usr/bin:/bin`,
				home,
			});
			assert.equal(res.status, 1);
			const out = res[target.stream];
			assert.match(out, /could not start the selected Node\.js binary/);
			assert.match(out, new RegExp(nodePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
			assert.match(out, /exit code 134/);
			assert.doesNotMatch(out, /unsupported version/i);
			assert.doesNotMatch(out, /SECRET_TOKEN|sk-test-should-never-leak|libsimdjson/);
			if (target.stream === "stderr") assert.equal(res.stdout, "");
		});

		it(`${target.name}: fails closed when node exits 0 without probe output`, () => {
			const home = makeTemp("vinci-probe-home-");
			const { bin } = makeFakeBin("exit 0");
			const res = runScript(target.shell, target.script, target.args, {
				pathDir: `${bin}:/usr/bin:/bin`,
				home,
			});
			assert.equal(res.status, 1);
			assert.match(res[target.stream], /could not start the selected Node\.js binary/);
			if (target.stream === "stderr") assert.equal(res.stdout, "");
		});

		it(`${target.name}: fails closed on ANSI/control bytes in probe version output`, () => {
			const home = makeTemp("vinci-probe-home-");
			const { bin } = makeFakeBin('printf "CAPABILITY:zstd:23.7.0\\033[31m"; exit 11');
			const res = runScript(target.shell, target.script, target.args, {
				pathDir: `${bin}:/usr/bin:/bin`,
				home,
			});
			assert.equal(res.status, 1);
			const out = res[target.stream];
			assert.match(out, /could not start the selected Node\.js binary/);
			assert.doesNotMatch(out, /\x1b/);
		});

		it(`${target.name}: passes the probe on a working Node 22.19+ runtime with zstd`, () => {
			const home = makeTemp("vinci-probe-home-");
			const { bin } = makeFakeBin(
				'if [ "$1" = "-e" ]; then printf "OK:22.19.0"; exit 0; fi; exit 42',
			);
			const res = runScript(target.shell, target.script, target.args, {
				pathDir: `${bin}:/usr/bin:/bin`,
				home,
			});
			const combined = `${res.stdout}${res.stderr}`;
			assert.doesNotMatch(combined, /could not start the selected Node\.js binary/);
			assert.doesNotMatch(combined, /createZstdDecompress/);
			assert.doesNotMatch(combined, /needs Node\.js v22\.19 or newer/);
		});
	}

	it("bin/vinci: keeps --version reachable on pure shell even when node is broken", () => {
		const home = makeTemp("vinci-probe-home-");
		const { bin } = makeFakeBin("exit 134");
		const res = runScript("bash", launcher, ["--version"], {
			pathDir: `${bin}:/usr/bin:/bin`,
			home,
		});
		assert.equal(res.status, 0);
		assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+$/);
	});

	it("updater doctor: reports Node version, zstd capability, and updater version separately", () => {
		const home = makeTemp("vinci-doctor-home-");
		const vinciHome = join(home, ".vinci-code");
		const versionDir = join(vinciHome, "versions", "0.0.68");
		mkdirSync(join(vinciHome, "bin"), { recursive: true });
		mkdirSync(join(vinciHome, "updater"), { recursive: true });
		mkdirSync(join(versionDir, "vinci", "bin"), { recursive: true });
		mkdirSync(join(versionDir, "packages", "coding-agent", "dist"), { recursive: true });
		writeFileSync(join(vinciHome, "bin", "vinci"), "#!/bin/sh\n", "utf8");
		writeFileSync(join(vinciHome, "updater", "update.mjs"), "// stub\n", "utf8");
		writeFileSync(join(vinciHome, "updater", "public-key.pem"), "stub\n", "utf8");
		writeFileSync(join(versionDir, "vinci", "bin", "vinci"), "#!/bin/bash\n", "utf8");
		writeFileSync(join(versionDir, "vinci", "identity.json"), JSON.stringify({ version: "0.0.68" }), "utf8");
		writeFileSync(join(versionDir, "packages", "coding-agent", "dist", "cli.js"), "// stub\n", "utf8");
		symlinkSync(versionDir, join(vinciHome, "current"));

		const res = spawnSync(process.execPath, [updater, "doctor"], {
			encoding: "utf8",
			env: { ...process.env, HOME: home, VINCI_HOME: vinciHome },
			timeout: 15_000,
		});
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, /^Vinci Code 0\.0\.68$/m);
		assert.match(res.stdout, /^Node: v\d+\.\d+\.\d+ \(/m);
		assert.match(res.stdout, /^Runtime capabilities: zstd=ok$/m);
		assert.match(res.stdout, /^Updater: ready \(0\.0\.44\)$/m);
		assert.match(res.stdout, /^Installation: healthy$/m);
	});
});
