import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const safeCodes = new Set(["ENOENT", "EACCES", "EPERM", "ABORT_ERR", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]);
const safeSignals = new Set(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGABRT", "SIGSEGV", "SIGQUIT"]);
export const MACOS_UNIX_SOCKET_MAX_BYTES = 103;

export function projectedTsxSocketPath(tmpDir, uid = process.geteuid?.() ?? process.getuid?.() ?? 501) {
	return join(tmpDir, `tsx-${uid}`, "9999999.pipe");
}

export function createTsxSafeTmpDir(preferredDir, options = {}) {
	const {
		platform = process.platform,
		uid = process.geteuid?.() ?? process.getuid?.() ?? 501,
		fallbackRoot = "/tmp",
	} = options;
	if (platform !== "darwin" || Buffer.byteLength(projectedTsxSocketPath(preferredDir, uid)) <= MACOS_UNIX_SOCKET_MAX_BYTES) {
		return { dir: preferredDir, cleanup() {} };
	}
	const dir = mkdtempSync(join(fallbackRoot, "vt-"));
	const projected = projectedTsxSocketPath(dir, uid);
	const bytes = Buffer.byteLength(projected);
	if (bytes > MACOS_UNIX_SOCKET_MAX_BYTES) {
		rmSync(dir, { recursive: true, force: true });
		throw new Error(
			`Projected tsx IPC socket path "${projected}" is ${bytes} bytes (macOS sun_path max ${MACOS_UNIX_SOCKET_MAX_BYTES}); set a shorter TMPDIR before retrying.`,
		);
	}
	return {
		dir,
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

// Output is untrusted even in --version tests. Classify it; never print a prefix, error.message,
// command, environment, path or raw line. Pattern-based secret masking misses unknown key shapes.
function outputSummary(value) {
	const text = typeof value === "string" ? value : "";
	return {
		bytes: Buffer.byteLength(text),
		kind: text.length === 0 ? "empty" : text.length < 64 && /^\d+\.\d+\.\d+\s*$/.test(text) ? "version" : "omitted",
	};
}

export function launcherStatus(error) {
	if (!error) return 0;
	return Number.isInteger(error.code) && error.code >= 0 && error.code <= 255
		? error.code
		: safeCodes.has(error.code) ? error.code : 1;
}

export function launcherDiagnostics(error, stdout, stderr, elapsedMs, timeoutMs) {
	const terminationRequested = error?.killed === true;
	const outputLimit = error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
	return JSON.stringify({
		status: launcherStatus(error),
		signal: safeSignals.has(error?.signal) ? error.signal : null,
		terminationRequested,
		elapsedMs: Math.max(0, Math.round(elapsedMs)),
		timeoutMs,
		// execFile also kills on maxBuffer overflow. Even at the deadline, report consistency,
		// not an unobserved timer callback as a proven cause.
		timeoutOutcome: outputLimit ? "output-limit" : terminationRequested
			? elapsedMs >= timeoutMs ? "deadline-consistent" : "termination-before-deadline"
			: "not-observed",
		stdout: outputSummary(stdout),
		stderr: outputSummary(stderr),
	});
}

export function launcherEnvironment(path, home, tmpDir = home) {
	return {
		PATH: path,
		HOME: home,
		TMPDIR: tmpDir,
		XDG_CONFIG_HOME: `${home}/config`,
		XDG_CACHE_HOME: `${home}/cache`,
		VINCI_HOME: `${home}/vinci-home`,
		VINCI_CODING_AGENT_DIR: `${home}/agent`,
		PI_CODING_AGENT_DIR: `${home}/agent`,
		VINCI_SOURCE_CLI: "1",
		VINCI_NO_BOOTSTRAP_HEAL: "1",
		VINCI_TOOL_BOOTSTRAP: "0",
		VINCI_UPDATE_DISABLED: "1",
		PI_OFFLINE: "1",
	};
}
