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

const stderrSignatures = [
	["listen-einval", /\blisten\s+EINVAL\b/],
	["listen-eperm", /\blisten\s+EPERM\b/],
	["listen-eacces", /\blisten\s+EACCES\b/],
	["listen-enametoolong", /\blisten\s+ENAMETOOLONG\b/],
	["listen-eaddrinuse", /\blisten\s+EADDRINUSE\b/],
	["other-providers-off", /Other providers are off\./],
	["unknown-vinci-model", /Unknown Vinci model:/],
	["module-not-found", /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/],
];

export function classifyStderrSignatures(value) {
	if (typeof value !== "string" || value.length === 0) return [];
	const matches = [];
	for (const [label, pattern] of stderrSignatures) {
		if (pattern.test(value)) matches.push(label);
	}
	return matches;
}

// Output is untrusted even in --version tests. Classify it; never print a prefix, error.message,
// command, environment, path or raw line. Pattern-based secret masking misses unknown key shapes.
function outputSummary(value, { allowSignatures = false } = {}) {
	const text = typeof value === "string" ? value : "";
	const signatures = allowSignatures ? classifyStderrSignatures(text) : [];
	return {
		bytes: Buffer.byteLength(text),
		kind: text.length === 0 ? "empty" : text.length < 64 && /^\d+\.\d+\.\d+\s*$/.test(text) ? "version" : "omitted",
		...(signatures.length > 0 ? { signatures } : {}),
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
		stderr: outputSummary(stderr, { allowSignatures: true }),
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
