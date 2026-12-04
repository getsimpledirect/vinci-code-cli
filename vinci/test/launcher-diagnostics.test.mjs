import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	classifyStderrSignatures,
	createTsxSafeTmpDir,
	launcherDiagnostics,
	launcherEnvironment,
	launcherStatus,
	MACOS_UNIX_SOCKET_MAX_BYTES,
	projectedTsxSocketPath,
} from "./launcher-diagnostics.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const canary = "TESTONLY_SYNTHETIC_CREDENTIAL_MUST_NEVER_APPEAR";
const path = `${dirname(process.execPath)}:/usr/bin:/bin`;

function execute(file, args, options = {}) {
	const started = performance.now();
	const timeout = options.timeout ?? 5_000;
	return new Promise((resolveRun) => {
		execFile(file, args, { encoding: "utf8", env: { PATH: path }, timeout, ...options }, (error, stdout, stderr) => {
			resolveRun({
				status: launcherStatus(error),
				stdout, stderr,
				diagnostic: JSON.parse(launcherDiagnostics(error, stdout, stderr, performance.now() - started, timeout)),
			});
		});
	});
}

function fixture(t, childSource, { withTsx = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), "vinci-launcher-diagnostic-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const directory of ["vinci/bin", "vinci/test", "packages/coding-agent/src", "packages/coding-agent/dist", "node_modules/.bin"])
		mkdirSync(join(root, directory), { recursive: true });
	copyFileSync(resolve(here, "../bin/vinci"), join(root, "vinci/bin/vinci"));
	for (const name of ["byok-launcher-integration.mjs", "launcher-diagnostics.mjs"])
		copyFileSync(join(here, name), join(root, "vinci/test", name));
	writeFileSync(join(root, "vinci/identity.json"), '{"version":"0.0.58"}\n');
	writeFileSync(join(root, "packages/coding-agent/src/cli.ts"), "// Inert fixture, never imported.\n");
	if (withTsx) {
		writeFileSync(join(root, "node_modules/.bin/tsx"), `#!/usr/bin/env node\n${childSource}\n`, { mode: 0o755 });
	}
	// The launcher's NORMAL dispatch (no VINCI_SOURCE_CLI override) executes the built runtime
	// through `node dist/cli.js`; give that lane the same inert child. Plain JS, spawned via node.
	writeFileSync(join(root, "packages/coding-agent/dist/cli.js"), `${childSource}\n`);
	return root;
}

test("diagnostics omit arbitrary secrets, arguments, error messages and terminal controls", () => {
	const output = `${canary} https://example.invalid/?token=${canary}\u001b]52;c;inert\u0007`;
	const diagnostic = launcherDiagnostics({ code: canary, signal: canary, message: output, cmd: output }, output, output, 9, 60_000);
	assert.equal(diagnostic.includes(canary), false, "unknown credential shape must be omitted");
	assert.equal(diagnostic.includes("example.invalid"), false, "URLs and arguments must be omitted");
	assert.equal(/[\u0000-\u001f]/.test(diagnostic), false, "terminal controls must be omitted");
	assert.equal(diagnostic.length < 512, true, "diagnostics stay bounded");
	const parsed = JSON.parse(diagnostic);
	assert.equal(parsed.stdout.kind, "omitted");
	assert.equal(parsed.stderr.kind, "omitted");
	assert.equal(parsed.status, 1);
	assert.equal(parsed.signal, null);
});

test("empty and version output are classified without echoing bytes", () => {
	const d = JSON.parse(launcherDiagnostics(null, "0.0.58\n", "", 2, 60_000));
	assert.equal(d.stdout.kind, "version");
	assert.equal(d.stdout.bytes, 7);
	assert.equal(d.stderr.kind, "empty");
	assert.equal(JSON.stringify(d).includes("0.0.58"), false);
});

test("output-limit termination is never mislabelled a timeout", () => {
	const d = JSON.parse(launcherDiagnostics({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }, "", "", 60_010, 60_000));
	assert.equal(d.timeoutOutcome, "output-limit");
});

test("termination before deadline and SIGTERM without a requested kill stay distinct", () => {
	const early = JSON.parse(launcherDiagnostics({ code: 143, killed: true }, "", "", 3, 60_000));
	const signal = JSON.parse(launcherDiagnostics({ code: null, signal: "SIGTERM", killed: false }, "", "", 3, 60_000));
	assert.equal(early.timeoutOutcome, "termination-before-deadline");
	assert.equal(signal.timeoutOutcome, "not-observed");
	assert.equal(signal.signal, "SIGTERM");
});

test("launcher environment allowlist does not accept inherited credentials or configuration", () => {
	const env = launcherEnvironment(path, "/synthetic-home");
	assert.equal(Object.keys(env).length, 13);
	assert.equal(Object.keys(env).some(key => /KEY|TOKEN|SECRET|PROVIDER|MODEL|NODE_OPTIONS|VINCI_ENV/.test(key)), false);
	assert.equal(env.HOME, "/synthetic-home");
	assert.equal(env.PI_CODING_AGENT_DIR, "/synthetic-home/agent");
	assert.equal(env.VINCI_UPDATE_DISABLED, "1");
	assert.equal(env.PI_OFFLINE, "1");
});

test("normal socket-free Node child reports success", async () => {
	const r = await execute(process.execPath, ["-e", 'process.stdout.write("0.0.58\\n")']);
	assert.equal(r.status, 0);
	assert.equal(r.diagnostic.terminationRequested, false);
	assert.equal(r.diagnostic.timeoutOutcome, "not-observed");
});

test("external/self SIGTERM is different from execFile timeout", async () => {
	const r = await execute(process.execPath, ["-e", 'process.kill(process.pid,"SIGTERM")']);
	assert.equal(r.diagnostic.signal, "SIGTERM");
	assert.equal(r.diagnostic.terminationRequested, false);
	assert.equal(r.diagnostic.timeoutOutcome, "not-observed");
});

test("maxBuffer failure is bounded and secret-safe with an actual child", async () => {
	const r = await execute(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(canary)}.repeat(100))`], { maxBuffer: 128 });
	assert.equal(r.diagnostic.timeoutOutcome, "output-limit");
	assert.equal(JSON.stringify(r.diagnostic).includes(canary), false);
});

test("real launcher with inert child: natural exit143 is not timeout evidence", async t => {
	const root = fixture(t, "process.exit(143)");
	const r = await execute("bash", [join(root, "vinci/bin/vinci"), "--model", "forte", "--version"], {
		env: launcherEnvironment(path, root),
	});
	assert.equal(r.status, 143, "wrapper must preserve natural child status");
	assert.equal(r.diagnostic.signal, null);
	assert.equal(r.diagnostic.terminationRequested, false);
	assert.equal(r.diagnostic.timeoutOutcome, "not-observed");
	t.diagnostic(JSON.stringify(r.diagnostic));
});

test("real launcher with inert child: execFile timeout can produce the exact CI exit143", async t => {
	const root = fixture(t, 'process.on("SIGTERM",()=>process.exit(143));process.stdout.write("READY\\n");setInterval(()=>{},1000)');
	const r = await execute("bash", [join(root, "vinci/bin/vinci"), "--model", "forte", "--version"], {
		env: launcherEnvironment(path, root), timeout: 800,
	});
	assert.equal(r.stdout.includes("READY"), true, "inert child installed handler before timer");
	assert.equal(r.status, 143, "wrapper plus timeout reproduces the observed status");
	assert.equal(r.diagnostic.signal, null);
	assert.equal(r.diagnostic.terminationRequested, true);
	assert.equal(r.diagnostic.timeoutOutcome, "deadline-consistent");
	t.diagnostic(JSON.stringify(r.diagnostic));
});

test("full 102-case launcher matrix uses real shell and inert child without inherited keys", async t => {
	// withTsx:false is the lane control: the byok test must strip VINCI_SOURCE_CLI and dispatch
	// through the launcher's own dist selection. If it ever goes back to forcing the tsx wrapper,
	// the launcher here finds no tsx and refuses, and this matrix fails.
	const root = fixture(t, 'if(process.env.OPENROUTER_API_KEY){process.stderr.write(process.env.OPENROUTER_API_KEY);process.exit(7)}process.stdout.write("0.0.58\\n")', { withTsx: false });
	writeFileSync(join(root, ".vinci-code.env"), `printf '%s' '${canary}' >&2\nexit 78\n`);
	const r = await execute(process.execPath, [join(root, "vinci/test/byok-launcher-integration.mjs")], {
		env: { PATH: path, HOME: root, TMPDIR: root, OPENROUTER_API_KEY: canary }, timeout: 30_000,
	});
	assert.equal(r.status, 0, `inert matrix: ${JSON.stringify(r.diagnostic)}`);
	assert.equal(r.stdout.includes("102 managed flag cases accepted"), true);
	assert.equal((r.stdout + r.stderr).includes(canary), false);
	assert.equal(readFileSync(join(root, ".vinci-code.env"), "utf8").includes(canary), true, "caller profile stays untouched");
	assert.equal(readFileSync(join(root, "vinci/test/byok-launcher-integration.mjs"), "utf8").includes("timeoutMs = 60_000"), true);
	assert.equal(readFileSync(join(root, "vinci/bin/vinci")).equals(readFileSync(resolve(here, "../bin/vinci"))), true);
});

for (const [name, childSource] of [
	["nonzero exit", `process.stdout.write(${JSON.stringify(canary)});process.stderr.write(${JSON.stringify(canary)});process.exit(7)`],
	["malformed version", `process.stdout.write(${JSON.stringify(canary)})`],
]) {
	test(`actual assertion for ${name} preserves failure without leaking child output`, async t => {
		const root = fixture(t, childSource);
		const r = await execute(process.execPath, [join(root, "vinci/test/byok-launcher-integration.mjs"), "--forte-only"], {
			env: { PATH: path, HOME: root, TMPDIR: root },
		});
		assert.equal(r.status, 1, "invalid launch must still fail");
		assert.equal((r.stdout + r.stderr).includes(canary), false, "failure output must omit synthetic secret");
		assert.equal(r.stderr.includes('"stdout":{"bytes":'), true, "sanitized metadata must be retained");
		assert.equal(r.stderr.includes('"stderr":{"bytes":'), true);
		assert.equal(r.stderr.includes('"timeoutMs":60000'), true, "original timeout must remain unchanged");
		assert.equal(r.stderr.includes('"kind":"omitted"'), true);
	});
}

test("createTsxSafeTmpDir preserves preferredDir on Linux and short darwin paths", () => {
	const longDir = "/var/folders/long/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
	const linux = createTsxSafeTmpDir(longDir, { platform: "linux", uid: 501 });
	assert.equal(linux.dir, longDir);
	linux.cleanup();

	const shortDir = "/tmp/vt-ok";
	const shortDarwin = createTsxSafeTmpDir(shortDir, { platform: "darwin", uid: 501 });
	assert.equal(shortDarwin.dir, shortDir);
	shortDarwin.cleanup();
});

test("createTsxSafeTmpDir allocates a private short dir on darwin when TMPDIR exceeds sun_path bound (#139)", () => {
	const fallback = mkdtempSync(join("/tmp", "vt-base-"));
	let res;
	try {
		const longPreferred = join(fallback, "a".repeat(95));
		mkdirSync(longPreferred, { recursive: true });
		res = createTsxSafeTmpDir(longPreferred, { platform: "darwin", uid: 501, fallbackRoot: "/tmp" });
		assert.notEqual(res.dir, longPreferred);
		assert.equal(existsSync(res.dir), true);
		assert.equal(statSync(res.dir).mode & 0o777, 0o700);
		assert.equal(
			Buffer.byteLength(projectedTsxSocketPath(res.dir, 501)) <= MACOS_UNIX_SOCKET_MAX_BYTES,
			true,
			`projected socket path too long: ${projectedTsxSocketPath(res.dir, 501)}`,
		);
	} finally {
		res?.cleanup();
		rmSync(fallback, { recursive: true, force: true });
	}
	assert.equal(existsSync(res.dir), false, "cleanup must remove allocated short temp directory");
});

test("createTsxSafeTmpDir fails clearly without leaking when fallbackRoot also exceeds sun_path bound (#139)", () => {
	const longFallback = mkdtempSync(join("/tmp", `vt-over-${"x".repeat(80)}-`));
	try {
		assert.throws(
			() => createTsxSafeTmpDir(longFallback, { platform: "darwin", uid: 501, fallbackRoot: longFallback }),
			(error) => {
				assert.match(error.message, /Projected tsx IPC socket path/);
				assert.match(error.message, /bytes \(macOS sun_path max 103\); set a shorter TMPDIR/);
				return true;
			},
		);
		assert.equal(existsSync(longFallback), true);
	} finally {
		rmSync(longFallback, { recursive: true, force: true });
	}
});

test("launcherEnvironment allows explicit TMPDIR override within the 13-key allowlist (#139)", () => {
	const env = launcherEnvironment(path, "/synthetic-home", "/tmp/vt-123456");
	assert.equal(Object.keys(env).length, 13);
	assert.equal(env.HOME, "/synthetic-home");
	assert.equal(env.TMPDIR, "/tmp/vt-123456");
});

test("byok-launcher-integration wires createTsxSafeTmpDir cleanly when parent TMPDIR exceeds 90 bytes (#139)", async t => {
	const root = fixture(t, 'process.stdout.write("0.0.58\\n")');
	const longTmp = join(root, "long-parent-tmpdir-0123456789abcdef0123456789abcdef0123456789abcdef");
	mkdirSync(longTmp, { recursive: true });
	const r = await execute(process.execPath, [join(root, "vinci/test/byok-launcher-integration.mjs"), "--forte-only"], {
		env: { PATH: path, HOME: root, TMPDIR: longTmp },
	});
	assert.equal(r.status, 0, `long TMPDIR launch failed: ${JSON.stringify(r.diagnostic)}`);
});

test("stderr diagnostic surfaces allowlisted listen/launcher signatures without leaking secrets or paths (#140)", () => {
	const noisyStderr = `Error: listen EINVAL: invalid argument /var/folders/${canary}/tsx-501/12345.pipe\n${canary} https://example.invalid/?token=${canary}\u001b]52;c;bad\u0007`;
	const noisyStdout = `Error: listen EINVAL /tmp/${canary}/stdout.pipe\n`;
	const diagnostic = launcherDiagnostics({ code: 1, message: noisyStderr, cmd: noisyStderr }, noisyStdout, noisyStderr, 12, 60_000);
	assert.equal(diagnostic.includes(canary), false, "secrets must still be omitted");
	assert.equal(diagnostic.includes("tsx-501"), false, "paths must still be omitted");
	assert.equal(diagnostic.includes("example.invalid"), false, "URLs must still be omitted");
	assert.equal(/[\u0000-\u001f]/.test(diagnostic), false, "terminal controls must still be omitted");
	assert.equal(diagnostic.length < 512, true, "diagnostics stay bounded");
	const parsed = JSON.parse(diagnostic);
	assert.equal(parsed.stderr.kind, "omitted");
	assert.deepEqual(parsed.stderr.signatures, ["listen-einval"]);
	assert.equal("signatures" in parsed.stdout, false, "stdout signatures must not be surfaced");

	const cases = [
		["listen EPERM: operation not permitted /tmp/tsx-501/1.pipe", ["listen-eperm"]],
		["listen EACCES: permission denied /tmp/tsx-501/1.pipe", ["listen-eacces"]],
		["listen ENAMETOOLONG /tmp/very/long/tsx-501/1.pipe", ["listen-enametoolong"]],
		["listen EADDRINUSE: address already in use", ["listen-eaddrinuse"]],
		["✗ Other providers are off. Vinci models: auto, mezzo, forte", ["other-providers-off"]],
		["✗ Unknown Vinci model: invalid-model", ["unknown-vinci-model"]],
		["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'", ["module-not-found"]],
		["Error: Cannot find module './missing.js' (MODULE_NOT_FOUND)", ["module-not-found"]],
	];
	for (const [sample, expectedSignatures] of cases) {
		assert.deepEqual(classifyStderrSignatures(sample), expectedSignatures);
	}
	assert.deepEqual(classifyStderrSignatures("arbitrary unallowlisted error"), []);
	assert.equal("signatures" in JSON.parse(launcherDiagnostics({ code: 1 }, "", "arbitrary error", 5, 60_000)).stderr, false);

	const combined = [
		"listen EINVAL /tmp/1.pipe",
		...cases.slice(0, -1).map(([sample]) => sample),
	].join("\n");
	const worstCaseDiagnostic = launcherDiagnostics({ code: 1 }, "", combined, 99_999, 60_000);
	assert.equal(worstCaseDiagnostic.length < 512, true, `all signatures together exceeded 512 bytes: ${worstCaseDiagnostic.length}`);
	assert.deepEqual(JSON.parse(worstCaseDiagnostic).stderr.signatures, [
		"listen-einval",
		"listen-eperm",
		"listen-eacces",
		"listen-enametoolong",
		"listen-eaddrinuse",
		"other-providers-off",
		"unknown-vinci-model",
		"module-not-found",
	]);
});

test("actual byok-launcher-integration failure surfaces allowlisted stderr signature without leaking child output (#140)", async t => {
	const root = fixture(t, `process.stderr.write(${JSON.stringify(`Error: listen EINVAL: invalid argument /tmp/${canary}/tsx-501/999.pipe\n`)});process.exit(1)`);
	const r = await execute(process.execPath, [join(root, "vinci/test/byok-launcher-integration.mjs"), "--forte-only"], {
		env: { PATH: path, HOME: root, TMPDIR: root },
	});
	assert.equal(r.status, 1, "failing child must still fail integration test");
	assert.equal((r.stdout + r.stderr).includes(canary), false, "failure output must omit synthetic secret");
	assert.equal(r.stderr.includes("tsx-501"), false, "failure output must omit socket path");
	assert.equal(r.stderr.includes('"signatures":["listen-einval"]'), true, `expected allowlisted stderr signature in diagnostic: ${r.stderr}`);
});
