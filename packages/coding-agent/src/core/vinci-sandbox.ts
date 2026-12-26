/**
 * VINCI_CODE — OS-level filesystem sandbox for the bash tool.
 *
 * Vinci runs an autonomous 4B for non-programmers. The permission guards (vinci-guard/scope) are one
 * layer, but they depend on the USER noticing a confirm — and Claude Code's own data shows users
 * approve ~93% of prompts. So we add an INDEPENDENT layer that doesn't depend on attention: run every
 * local bash/write/edit operation inside an OS sandbox that denies ungranted filesystem writes.
 * Explicit directory/file exceptions and independent protected-path rules are listed below.
 *
 *  - WRITES allowed: a project directory, explicitly approved additional directories, narrow build
 *    caches, a private process temp directory, and the backend's writable /dev. HOME, /Volumes and
 *    sibling projects are not implicit grants. Launching in HOME requires explicit authorization.
 *  - Credential and startup paths are write-protected independently of directory scope. An explicit
 *    file grant can authorize a deliberate file edit; granting its parent does not authorize it.
 *  - Cloud CLI configuration has no implicit write grant. A signed invocation or explicit directory
 *    approval can grant operational writes; credential and startup protections still apply.
 *  - Sandboxed commands cannot read locked token stores or use external NETWORK without an exact
 *    invocation grant. Project .env files and operational CLI credentials remain readable.
 *  - Destruction INSIDE a writable root is NOT this layer's job — that is the
 *    guard's confirm tiers + /undo + git. This layer stops writes to places outside the root set.
 *
 * macOS uses the built-in `sandbox-exec` (seatbelt); Linux uses `bwrap` (bubblewrap) if installed.
 * If neither is available, local bash/write/edit fail closed. VINCI_NO_SANDBOX=1 remains an explicit developer
 * bypass. Gated by VINCI_CODE; upstream Pi is untouched.
 */

import { execFile, spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	accessSync,
	existsSync,
	constants as fsConstants,
	lstatSync,
	mkdtempSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { waitForChildProcess } from "../utils/child-process.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { getShellConfig, killProcessTree } from "../utils/shell.ts";
import { getSandboxRecoveryGuidance } from "./sandbox-guidance.ts";

export type VinciSandboxDenialReason = "policy" | "startup" | "grant-invalid";

export class VinciSandboxGrantError extends Error {
	readonly reason: VinciSandboxDenialReason = "grant-invalid";

	constructor(message: string) {
		super(message);
		this.name = "VinciSandboxGrantError";
	}
}

export interface VinciOneTimeWriteTarget {
	path: string;
	dev: number;
	ino: number;
	kind: "dir" | "file";
}

export interface VinciSandboxInvocation {
	command: string;
	backend?: "seatbelt" | "bwrap";
	denialMarker?: string;
	startupToken?: string;
}

export interface VinciSandboxPlanOptions {
	trackStartup?: boolean;
	trackDenials?: boolean;
}

export function vinciSandboxEnabled(): boolean {
	return process.env.VINCI_CODE === "1" && process.env.VINCI_NO_SANDBOX !== "1";
}

const SECURITY_GRANT = /^# vinci-security-grant:([a-f0-9]{32}):([a-z,]+):([a-f0-9]{64})\n/;
const WRITE_GRANT_PREFIX = "# vinci-write-grant:";
const WRITE_GRANT = /^# vinci-write-grant:([a-f0-9]{32}):([A-Za-z0-9_-]+):([a-f0-9]{64})\n/;
const consumedSecurityGrants = new Set<string>();
const directoryGrants = new Map<string, Set<string>>();
const fileGrants = new Map<string, Set<string>>();
const configuredPathCache = new Map<string, string[]>();
let privateTemp: string | undefined;

const CLOUD_OR_SHARED_SEGMENT =
	/(?:^|\/)(?:Google Drive|My Drive|iCloud Drive|OneDrive(?:\s*-\s*[^/]+)?|Dropbox(?:\s*\([^/]+\))?)(?:\/|$)/i;
const MACOS_CLOUD_CONTAINER = /(?:^|\/)Library\/(?:CloudStorage|Mobile Documents)(?:\/|$)/i;

/** True when a path lies inside a cloud-sync or shared/external volume whose sync state cannot be established locally. */
export function vinciIsCloudOrSharedPath(path: string): boolean {
	const normalized = path.replaceAll("\\", "/");
	return (
		/^\/Volumes(?:\/|$)/i.test(normalized) ||
		MACOS_CLOUD_CONTAINER.test(normalized) ||
		CLOUD_OR_SHARED_SEGMENT.test(normalized)
	);
}

function isForbiddenGrantRoot(canonical: string): boolean {
	return [
		sep,
		realOrSelf(homedir()),
		realOrSelf("/Volumes"),
		realOrSelf(tmpdir()),
		realOrSelf("/tmp"),
		realOrSelf("/private/tmp"),
	].includes(canonical);
}

function pathIntersectsProtected(cwd: string, canonical: string, kind: "dir" | "file"): boolean {
	if (
		vinciSensitiveNoWrite(cwd).some(
			(protectedPath) =>
				canonical === protectedPath ||
				canonical.startsWith(protectedPath + sep) ||
				protectedPath.startsWith(canonical + sep),
		)
	) {
		return true;
	}
	return kind === "dir" && vinciProtectedAncestorPaths(cwd).includes(canonical);
}

export type VinciOneTimeWriteTargetCheck =
	| { status: "ok"; target: VinciOneTimeWriteTarget }
	| { status: "missing" }
	| { status: "symlink" }
	| { status: "cloud"; canonical: string }
	| { status: "protected"; canonical: string }
	| { status: "ambiguous"; reason: string };

function stripTrailingSeparators(path: string): string {
	let trimmed = path;
	while (trimmed.length > 1 && trimmed.endsWith(sep)) trimmed = trimmed.slice(0, -1);
	return trimmed;
}

/** Reject any symlink component on the path (except macOS root-owned /var, /tmp, /etc aliases). */
function hasDisallowedSymlinkComponent(trimmedAbsolute: string): boolean {
	const parts = trimmedAbsolute.split(sep).filter(Boolean);
	let current: string = sep;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		current = join(current, part);
		if (process.platform === "darwin" && i === 0 && (part === "var" || part === "tmp" || part === "etc")) {
			continue;
		}
		if (lstatSync(current).isSymbolicLink()) return true;
	}
	return false;
}

/** Inspect and fingerprint a literal path for a single-invocation write grant without granting anything. */
export function vinciInspectOneTimeWriteTarget(cwd: string, path: string): VinciOneTimeWriteTargetCheck {
	if (!path || path.includes("\0") || path.includes("\n") || path.includes("\r")) {
		return { status: "ambiguous", reason: "target path contains unsupported characters" };
	}
	const unresolved = stripTrailingSeparators(unresolvedAbsolute(path));
	if (unresolved.split(sep).includes("..")) {
		return { status: "ambiguous", reason: "target path contains '..'" };
	}
	let lst: ReturnType<typeof lstatSync>;
	try {
		lst = lstatSync(unresolved);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
		return { status: "ambiguous", reason: "target metadata could not be read" };
	}
	try {
		if (lst.isSymbolicLink() || hasDisallowedSymlinkComponent(unresolved)) return { status: "symlink" };
	} catch {
		return { status: "ambiguous", reason: "target parent metadata could not be read" };
	}
	const canonical = canonicalWritePath(unresolved);
	if (!canonical) return { status: "ambiguous", reason: "target path could not be resolved" };
	const kind = lst.isDirectory() ? "dir" : lst.isFile() ? "file" : null;
	if (!kind) return { status: "ambiguous", reason: "target is not a regular file or directory" };
	if (vinciIsCloudOrSharedPath(unresolved) || vinciIsCloudOrSharedPath(canonical)) {
		return { status: "cloud", canonical };
	}
	if (isForbiddenGrantRoot(canonical) || pathIntersectsProtected(cwd, canonical, kind)) {
		return { status: "protected", canonical };
	}
	return { status: "ok", target: { path: canonical, dev: lst.dev, ino: lst.ino, kind } };
}

function validateOneTimeWriteTarget(cwd: string, target: unknown): VinciOneTimeWriteTarget {
	if (
		!target ||
		typeof target !== "object" ||
		typeof (target as VinciOneTimeWriteTarget).path !== "string" ||
		typeof (target as VinciOneTimeWriteTarget).dev !== "number" ||
		typeof (target as VinciOneTimeWriteTarget).ino !== "number" ||
		((target as VinciOneTimeWriteTarget).kind !== "dir" && (target as VinciOneTimeWriteTarget).kind !== "file")
	) {
		throw new VinciSandboxGrantError(
			"The one-time folder access grant contained an invalid target entry; nothing was started.",
		);
	}
	const entry = target as VinciOneTimeWriteTarget;
	if (!isAbsolute(entry.path) || /[\0\r\n]/.test(entry.path)) {
		throw new VinciSandboxGrantError(
			"The one-time folder access grant contained an invalid target path; nothing was started.",
		);
	}
	const current = canonicalWritePath(entry.path);
	if (!current || current !== entry.path) {
		throw new VinciSandboxGrantError(
			"An approved target path changed or resolved through a new link before launch; nothing was started.",
		);
	}
	if (vinciIsCloudOrSharedPath(current)) {
		throw new VinciSandboxGrantError(
			"Cloud or shared locations cannot use a one-time cache cleanup grant; nothing was started.",
		);
	}
	if (isForbiddenGrantRoot(current) || pathIntersectsProtected(cwd, current, entry.kind)) {
		throw new VinciSandboxGrantError("An approved target is or contains a protected path; nothing was started.");
	}
	let lst: ReturnType<typeof lstatSync>;
	try {
		lst = lstatSync(current);
	} catch {
		throw new VinciSandboxGrantError(
			"An approved target disappeared or became unreadable before launch; nothing was started.",
		);
	}
	if (lst.isSymbolicLink()) {
		throw new VinciSandboxGrantError("An approved target became a symlink before launch; nothing was started.");
	}
	const kindMatch = entry.kind === "dir" ? lst.isDirectory() : lst.isFile();
	if (!kindMatch || lst.dev !== entry.dev || lst.ino !== entry.ino) {
		throw new VinciSandboxGrantError("An approved target changed on disk after approval; nothing was started.");
	}
	return { path: current, dev: lst.dev, ino: lst.ino, kind: entry.kind };
}

/** Bind a single-use invocation-only write grant to cwd, fingerprinted targets, and exact command text. */
export function vinciSignOneTimeWriteGrant(
	command: string,
	cwd: string,
	targets: readonly VinciOneTimeWriteTarget[],
): string {
	if (targets.length === 0 || targets.length > 32) {
		throw new VinciSandboxGrantError("One-time folder access grants require 1 to 32 targets.");
	}
	const realCwd = realOrSelf(cwd);
	const validated = targets.map((target) => validateOneTimeWriteTarget(realCwd, target));
	const sorted = [...validated].sort((a, b) => a.path.localeCompare(b.path));
	const payloadB64 = Buffer.from(JSON.stringify({ cwd: realCwd, targets: sorted }), "utf8").toString("base64url");
	process.env.VINCI_SECURITY_NONCE ??= randomBytes(32).toString("hex");
	const grantId = randomBytes(16).toString("hex");
	const signature = createHmac("sha256", process.env.VINCI_SECURITY_NONCE)
		.update(`${realCwd}\0${grantId}\0write\0${payloadB64}\0${command}`)
		.digest("hex");
	return `# vinci-write-grant:${grantId}:${payloadB64}:${signature}\n${command}`;
}

function unwrapWriteGrant(
	command: string,
	cwd: string,
): { command: string; oneTimeWriteRoots: string[]; oneTimeWriteFiles: string[] } {
	if (!command.startsWith(WRITE_GRANT_PREFIX)) {
		return { command, oneTimeWriteRoots: [], oneTimeWriteFiles: [] };
	}
	const match = command.match(WRITE_GRANT);
	if (!match) {
		throw new VinciSandboxGrantError("The one-time folder access grant is malformed; nothing was started.");
	}
	const nonce = process.env.VINCI_SECURITY_NONCE;
	if (!nonce) {
		throw new VinciSandboxGrantError(
			"The one-time folder access grant has no active session key; nothing was started.",
		);
	}
	const grantId = match[1];
	const payloadB64 = match[2];
	const afterWriteGrant = command.slice(match[0].length);
	if (consumedSecurityGrants.has(grantId)) {
		throw new VinciSandboxGrantError(
			"The one-time folder access grant was already used or revoked; nothing was started.",
		);
	}
	const realCwd = realOrSelf(cwd);
	const expected = createHmac("sha256", nonce)
		.update(`${realCwd}\0${grantId}\0write\0${payloadB64}\0${afterWriteGrant}`)
		.digest("hex");
	const supplied = Buffer.from(match[3], "hex");
	if (supplied.length !== expected.length / 2 || !timingSafeEqual(supplied, Buffer.from(expected, "hex"))) {
		throw new VinciSandboxGrantError(
			"The one-time folder access grant did not match this command or working directory; nothing was started.",
		);
	}
	// Mark single-use immediately on receipt so a failed validation can never be replayed.
	consumedSecurityGrants.add(grantId);
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
	} catch {
		throw new VinciSandboxGrantError(
			"The one-time folder access grant payload could not be parsed; nothing was started.",
		);
	}
	if (
		!parsed ||
		typeof parsed !== "object" ||
		(parsed as { cwd?: unknown }).cwd !== realCwd ||
		!Array.isArray((parsed as { targets?: unknown }).targets)
	) {
		throw new VinciSandboxGrantError(
			"The one-time folder access grant no longer matches this working directory; nothing was started.",
		);
	}
	const rawTargets = (parsed as { targets: unknown[] }).targets;
	if (rawTargets.length === 0 || rawTargets.length > 32) {
		throw new VinciSandboxGrantError(
			"The one-time folder access grant target count is invalid; nothing was started.",
		);
	}
	const validated = rawTargets.map((entry) => validateOneTimeWriteTarget(realCwd, entry));
	return {
		command: afterWriteGrant,
		oneTimeWriteRoots: validated.filter((entry) => entry.kind === "dir").map((entry) => entry.path),
		oneTimeWriteFiles: validated.filter((entry) => entry.kind === "file").map((entry) => entry.path),
	};
}

function unwrapSecurityGrant(
	command: string,
	cwd: string,
): { command: string; networkAllowed: boolean; sensitiveReadAllowed: boolean; toolConfigRoots: string[] } {
	const match = command.match(SECURITY_GRANT);
	if (!match) return { command, networkAllowed: false, sensitiveReadAllowed: false, toolConfigRoots: [] };
	const nonce = process.env.VINCI_SECURITY_NONCE;
	const bare = command.slice(match[0].length);
	if (!nonce) return { command: bare, networkAllowed: false, sensitiveReadAllowed: false, toolConfigRoots: [] };
	const grantId = match[1];
	const scopes = match[2].split(",").sort().join(",");
	const expected = createHmac("sha256", nonce).update(`${cwd}\0${grantId}\0${scopes}\0${bare}`).digest("hex");
	const supplied = Buffer.from(match[3], "hex");
	const valid =
		!consumedSecurityGrants.has(grantId) &&
		supplied.length === expected.length / 2 &&
		timingSafeEqual(supplied, Buffer.from(expected, "hex"));
	if (valid) consumedSecurityGrants.add(grantId);
	return {
		command: bare,
		networkAllowed: valid && scopes.split(",").includes("network"),
		sensitiveReadAllowed: valid && scopes.split(",").includes("read"),
		toolConfigRoots: valid
			? scopes.split(",").flatMap((scope) => {
					const relativePath = TOOL_CONFIG_SCOPES[scope];
					return relativePath ? [join(realOrSelf(homedir()), relativePath)] : [];
				})
			: [],
	};
}

export function vinciSensitiveNoRead(cwd: string): string[] {
	const home = realOrSelf(homedir());
	const paths = [
		...LOCKED_HOME_SECRETS.map((entry) => `${home}/${entry}`),
		// Project credential-token STORES (npm / pypi / netrc auth) stay unreadable — a runaway command
		// shouldn't be able to slurp a raw token out of them.
		...[".npmrc", ".pypirc", ".netrc"].map((entry) => `${cwd}/${entry}`),
	];
	// NOTE: .env / .env.* / .envrc / *.tfvars are deliberately NOT deny-read. A project's own commands
	// (dotenv, direnv, terraform, vite, next, jest…) MUST read their config to run — blocking that broke
	// "just run my project" in Auto mode (dotenv → EPERM on .env). Redaction covers recognized formats
	// on supported tool/model boundaries; it is not a guarantee for every value or persistence path.
	// External network stays denied by default, subject to the local IPC caveat in seatbeltProfile.
	return [...new Set(paths.map(realOrSelf).filter((entry) => existsSync(entry)))];
}

/** An absolute spelling of `p` without lexical `..` collapse: `link/..` must reach the OS as written. */
function unresolvedAbsolute(p: string): string {
	return isAbsolute(p) ? p : `${process.cwd()}${sep}${p}`;
}

/** Physical path (the OS realpath follows `link/..` through the link; the JS one collapses it first). */
function realOrSelf(p: string): string {
	try {
		return realpathSync.native(unresolvedAbsolute(p));
	} catch {
		return resolve(p);
	}
}

function canonicalWritePath(path: string): string | undefined {
	let candidate = unresolvedAbsolute(path);
	const missing: string[] = [];
	for (let depth = 0; depth < 256; depth++) {
		try {
			lstatSync(candidate);
			// A `..` after a missing component cannot be resolved physically yet: refuse it.
			if (missing.includes("..")) return undefined;
			return resolve(realpathSync.native(candidate), ...missing.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			try {
				// Grants reject dangling links (protection follows them in protectedWritePaths).
				if (lstatSync(candidate).isSymbolicLink()) return undefined;
			} catch {
				/* missing component */
			}
			const parent = dirname(candidate);
			if (parent === candidate) return undefined;
			missing.push(basename(candidate));
			candidate = parent;
		}
	}
	return undefined;
}

/**
 * Every path a protected `path` depends on, walked component by component with links followed by hand: each
 * link on the way that this user could replace, the first missing component (creating it, as a directory or as
 * a link, would decide where the path lands), the destination that component would give, and the final physical
 * path. Fail closed: an unreadable component is protected itself.
 */
function protectedWritePaths(path: string): string[] {
	return protectedWalk(path).paths;
}

const MAX_PROTECTED_SYMLINK_HOPS = 40;

/** The walk behind protectedWritePaths: its protected paths, every link it visited (in order), and every non-link directory component traversed. */
function protectedWalk(path: string): { paths: string[]; links: string[]; dirs: string[] } {
	const out = new Set<string>();
	const chainLinks: string[] = [];
	const chainDirs: string[] = [];
	let pending = unresolvedAbsolute(path)
		.split(sep)
		.filter((part) => part !== "");
	let current: string = sep;
	let links = 0;
	let steps = 0;
	while (pending.length > 0) {
		const part = pending.shift()!;
		if (part === ".") continue;
		// 41 links of at most PATH_MAX each stay below this; past it, refuse rather than protect less.
		if (++steps > 131072)
			throw new Error(`Vinci cannot resolve the protected path ${path}. Shorten its link chain to re-enable bash.`);
		if (part === "..") {
			// `current` holds no links, so its parent is the physical parent.
			current = dirname(current);
			continue;
		}
		const next = join(current, part);
		let isLink: boolean;
		try {
			isLink = lstatSync(next).isSymbolicLink();
		} catch (error) {
			out.add(next);
			if ((error as NodeJS.ErrnoException).code === "ENOENT") out.add(resolve(next, ...pending));
			return { paths: [...out], links: chainLinks, dirs: chainDirs };
		}
		if (isLink) {
			if (userCanReplace(next)) out.add(next);
			// Every visited link feeds the ancestor pass, even one this user cannot replace: its parent may be locked
			// while a directory above it can still be renamed aside.
			chainLinks.push(next);
			// The OS refuses to resolve more than 32 (macOS) or 40 (Linux) links (ELOOP), so a chain past 40 cannot be written through.
			if (++links > MAX_PROTECTED_SYMLINK_HOPS) return { paths: [...out], links: chainLinks, dirs: chainDirs };
			const destination = readlinkSync(next);
			pending = [...destination.split(sep).filter((piece) => piece !== ""), ...pending];
			if (isAbsolute(destination)) current = sep;
			continue;
		}
		current = realOrSelf(next);
		if (pending.length > 0) chainDirs.push(current);
	}
	out.add(current);
	return { paths: [...out], links: chainLinks, dirs: chainDirs };
}

/**
 * Whether this user (and so a sandboxed child) could replace the entry `path` names: its directory is writable now,
 * or this user owns it and so could make it writable (a 0555 directory is one chmod away). Fail closed.
 */
function userCanReplace(path: string): boolean {
	const parent = dirname(path);
	try {
		accessSync(parent, fsConstants.W_OK);
		return true;
	} catch {}
	try {
		const uid = process.getuid?.();
		return uid === undefined || statSync(parent).uid === uid;
	} catch {
		return true;
	}
}

function configuredPaths(name: string): string[] {
	const value = process.env[name];
	if (!value) return [];
	if (value.length > 65536) throw new Error(`${name} exceeds the configuration size limit. Choose fewer paths.`);
	const key = `${name}\0${homedir()}\0${value}`;
	const previous = configuredPathCache.get(key);
	if (previous) return previous;
	let paths: unknown;
	try {
		paths = JSON.parse(value);
	} catch {
		throw new Error(`${name} must be a JSON array of absolute paths. Correct the launch configuration.`);
	}
	if (
		!Array.isArray(paths) ||
		paths.length > 32 ||
		paths.some((path) => typeof path !== "string" || !isAbsolute(normalizePath(path)))
	) {
		throw new Error(`${name} must contain at most 32 absolute paths. Correct the launch configuration.`);
	}
	const canonicalPaths = paths.map((path: string) => {
		const canonical = canonicalWritePath(normalizePath(path));
		if (!canonical || canonical === sep)
			throw new Error(
				`${name} cannot authorize an unresolved path or the filesystem root. Choose a narrower directory.`,
			);
		if (
			existsSync(canonical) &&
			(name.endsWith("FILES") ? !statSync(canonical).isFile() : !statSync(canonical).isDirectory())
		) {
			throw new Error(
				`${name} contains the wrong filesystem object type. Configure regular files or directories as appropriate.`,
			);
		}
		return canonical;
	});
	configuredPathCache.set(key, canonicalPaths);
	return canonicalPaths;
}

function scopedPaths(cwd: string, files = false): string[] {
	const project = realOrSelf(cwd);
	const grants = (files ? fileGrants : directoryGrants).get(project) ?? [];
	// Pin approvals to physical destinations. Retargeting a granted path does not widen its grant.
	return [
		...new Set([...grants, ...configuredPaths(files ? "VINCI_SANDBOX_WRITE_FILES" : "VINCI_SANDBOX_WRITE_ROOTS")]),
	].filter((path) => canonicalWritePath(path) === path);
}

function implicitProjectAllowed(project: string): boolean {
	return ![
		sep,
		realOrSelf(homedir()),
		realOrSelf("/Volumes"),
		realOrSelf(tmpdir()),
		realOrSelf("/tmp"),
		realOrSelf("/private/tmp"),
	].includes(project);
}

export function vinciGrantWriteDirectory(cwd: string, path: string): string {
	const canonical = canonicalWritePath(resolvePath(path, cwd));
	if (!canonical || canonical === sep)
		throw new Error(
			"Vinci cannot authorize the filesystem root or an unresolved directory. Choose a narrower directory.",
		);
	if (existsSync(canonical) && !statSync(canonical).isDirectory())
		throw new Error("The write grant requires a directory. Use /allow-file for one file.");
	const project = realOrSelf(cwd);
	const grants = directoryGrants.get(project) ?? new Set<string>();
	grants.add(canonical);
	directoryGrants.set(project, grants);
	return canonical;
}

export function vinciGrantWriteFile(cwd: string, path: string): string {
	const canonical = canonicalWritePath(resolvePath(path, cwd));
	if (!canonical || canonical === sep || (existsSync(canonical) && !statSync(canonical).isFile())) {
		throw new Error("The write grant requires a resolvable file path. Choose a regular file.");
	}
	const project = realOrSelf(cwd);
	const grants = fileGrants.get(project) ?? new Set<string>();
	grants.add(canonical);
	fileGrants.set(project, grants);
	return canonical;
}

export function vinciResetSandboxPermissions(): void {
	directoryGrants.clear();
	fileGrants.clear();
	consumedSecurityGrants.clear();
	configuredPathCache.clear();
	process.env.VINCI_SECURITY_NONCE = randomBytes(32).toString("hex");
}

export function vinciSandboxWriteGranted(cwd: string, path: string): boolean {
	const target = canonicalWritePath(path);
	if (!target) return false;
	const project = realOrSelf(cwd);
	const directories = scopedPaths(cwd);
	if (implicitProjectAllowed(project)) directories.push(project);
	return (
		scopedPaths(cwd, true).includes(target) ||
		directories.some((root) => target === root || target.startsWith(root + sep))
	);
}

function processTemp(): string {
	if (!privateTemp) {
		privateTemp = realOrSelf(mkdtempSync(join(tmpdir(), "vinci-shell-")));
		const owned = privateTemp;
		process.once("exit", () => {
			rmSync(owned, { recursive: true, force: true });
		});
	}
	return privateTemp;
}

const BUILD_CACHES = [
	".npm/_cacache",
	".npm/_logs",
	".cache/pip",
	".cache/uv",
	".cache/go-build",
	".yarn/berry/cache",
	".pnpm-store",
	".bun/install/cache",
	".cargo/registry",
];

/** No implicit HOME, sibling-parent, external-drive or shared-temp-container write authority. */
export function vinciWritableRoots(cwd: string): string[] {
	const home = realOrSelf(homedir());
	const project = realOrSelf(cwd);
	const roots = new Set(scopedPaths(cwd));
	if (implicitProjectAllowed(project)) roots.add(project);
	roots.add(processTemp());
	for (const cache of BUILD_CACHES) {
		const path = join(home, cache);
		// Cache symlinks cannot turn a default exception into a different writable directory.
		if (canonicalWritePath(path) === path) roots.add(path);
	}
	return [...roots];
}

// Default credential read/write protection is independent of directory grants. Deliberate writes
// require an exact file grant; reads require a signed invocation.
const LOCKED_HOME_SECRETS = [".ssh", ".gnupg", ".netrc", ".npmrc", ".pypirc"];

// Operational cloud configuration may need writes even for inspection (locks, active contexts,
// token caches). A signed one-command tool scope preserves that workflow without a default grant.
const TOOL_CONFIG_SCOPES: Record<string, string> = {
	gcloud: ".config/gcloud",
	aws: ".aws",
	kube: ".kube",
	docker: ".docker",
};

// Tool-directory grants leave the main credential/context files read-only by default.
const TOOL_CONFIG_PROTECTED_WRITES = [
	".aws/credentials",
	".aws/config",
	".kube/config",
	".docker/config.json",
	".config/gcloud/application_default_credentials.json",
	".config/gcloud/credentials.db",
];
const STARTUP_PATHS = [
	".bashrc",
	".bash_profile",
	".bash_login",
	".bash_logout",
	".zshrc",
	".zshenv",
	".zprofile",
	".zlogin",
	".zlogout",
	".profile",
	".gitconfig",
	".inputrc",
	".config/fish",
	".config/autostart",
	".config/systemd/user",
	".local/share/systemd/user",
	"Library/LaunchAgents",
];

function protectedEntryPaths(): string[] {
	const home = realOrSelf(homedir());
	return [...LOCKED_HOME_SECRETS, ...TOOL_CONFIG_PROTECTED_WRITES, ...STARTUP_PATHS].map((entry) => join(home, entry));
}

export function vinciSensitiveNoWrite(_cwd: string): string[] {
	return [...new Set(protectedEntryPaths().flatMap((path) => [path, ...protectedWritePaths(path)]))];
}

/**
 * [vinci] Directories that hold a protected chain: every physical ancestor of each link or target path
 * and every intermediate directory component the protected walk visits (whether or not this user can
 * replace the link, and including directories traversed before `..`), up to but not including the
 * filesystem root, that this user could replace. The macOS seatbelt profile denies writes to each
 * directory itself, so renaming, removing or re-moding it is refused while creating and editing
 * entries inside it stays allowed. Kept out of vinciSensitiveNoWrite, which protects whole subtrees.
 * macOS seatbelt only; bubblewrap does not use this list.
 * Cost: in the sandbox, renaming such a directory, including a project root that holds part of a
 * protected chain, is refused. Fail closed like the walk: a directory whose ownership cannot be
 * read is included.
 */
export function vinciProtectedAncestorPaths(_cwd: string): string[] {
	const out = new Set<string>();
	const checked = new Set<string>();
	const addAncestors = (directory: string) => {
		for (let current = directory; current !== dirname(current); current = dirname(current)) {
			if (checked.has(current)) break;
			checked.add(current);
			if (userCanReplace(current)) out.add(current);
		}
	};
	for (const entry of protectedEntryPaths()) {
		const walk = protectedWalk(entry);
		for (const link of walk.links) addAncestors(dirname(link));
		for (const dir of walk.dirs) addAncestors(dir);
		for (const path of walk.paths) addAncestors(dirname(path));
	}
	return [...out];
}

/**
 * Protected paths bubblewrap binds read-only. Bind mounts follow links, so a chain link would make its whole
 * destination read-only; its destination is listed on its own. Chain links are protected by the macOS profile only.
 */
export function vinciBwrapReadOnlyPaths(cwd: string): string[] {
	const entries = new Set(protectedEntryPaths());
	return vinciSensitiveNoWrite(cwd).filter((r) => existsSync(r) && !isProtectedChainLink(r, entries));
}

/** A link inside a protected chain (not a protected entry itself): a bind mount would follow it. */
function isProtectedChainLink(path: string, entries: Set<string>): boolean {
	if (entries.has(path)) return false;
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

const SEATBELT = "/usr/bin/sandbox-exec";

/** Single-line seatbelt profile: allow everything, deny all writes, then re-allow writes to the roots. */
function seatbeltProfile(
	cwd: string,
	networkAllowed: boolean,
	sensitiveReadAllowed: boolean,
	toolConfigRoots: string[],
	oneTimeWriteRoots: string[],
	oneTimeWriteFiles: string[],
	denialMarker?: string,
): string {
	const esc = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const tag = denialMarker ? ` (with message "${esc(denialMarker)}")` : "";
	const tagArg = denialMarker ? `(with message "${esc(denialMarker)}") ` : "";
	const roots = [...vinciWritableRoots(cwd), ...toolConfigRoots, ...oneTimeWriteRoots]
		.map((r) => `(subpath "${esc(r)}")`)
		.join(" ");
	// Re-deny the credential dirs LAST so they win even if a writable root (e.g. $HOME as cwd) covers them.
	const sensitive = vinciSensitiveNoWrite(cwd)
		.map((r) => `(subpath "${esc(r)}")`)
		.join(" ");
	// [vinci] The directories holding a protected chain themselves (not their contents) stay in place.
	const ancestors = vinciProtectedAncestorPaths(cwd)
		.map((r) => `(literal "${esc(r)}")`)
		.join(" ");
	const sensitiveReads = vinciSensitiveNoRead(cwd)
		.map((r) => `(subpath "${esc(r)}")`)
		.join(" ");
	const files = [...scopedPaths(cwd, true), ...oneTimeWriteFiles].map((path) => `(literal "${esc(path)}")`).join(" ");
	return [
		"(version 1)",
		"(allow default)", // reads, exec, network stay allowed
		// Block the internet (outbound to a real remote host) but ALLOW local IPC — unix-domain sockets
		// (tsx's ESM loader, vitest workers, many dev tools) and loopback. A blanket `(deny network*)`
		// broke commands opening local sockets (observed live: tsx → EPERM on listen). Local services
		// can themselves relay data, so this is not a complete exfiltration
		// boundary. Full network is restored only under a signed one-command grant.
		networkAllowed
			? ""
			: `(deny network*${tag}) (allow network-bind (local ip)) (allow network-inbound (local ip)) (allow network-outbound (remote ip "localhost:*")) (allow network-outbound (remote unix-socket)) (allow network-bind (local unix-socket))`,
		`(deny file-write*${tag})`,
		`(allow file-write* ${roots})`,
		'(allow file-write* (subpath "/dev"))', // /dev/null, /dev/tty, ptys
		sensitive ? `(deny file-write* ${tagArg}${sensitive})` : "", // crown jewels stay read-only (last match wins)
		files ? `(allow file-write* ${files})` : "", // explicit file authority does not unlock its parent
		ancestors ? `(deny file-write* ${tagArg}${ancestors})` : "", // after the file grants: a grant naming a chain directory cannot reopen it
		!sensitiveReadAllowed && sensitiveReads ? `(deny file-read* ${tagArg}${sensitiveReads})` : "",
	]
		.filter(Boolean)
		.join(" ");
}

/** Single-quote a string for safe embedding in a `/bin/bash -c '…'` wrapper. */
function sq(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

function shellInvocation(command: string, shellPath?: string, startupToken?: string): string {
	const shell = getShellConfig(shellPath);
	const args = /(?:^|\/)bash$/.test(shell.shell) ? ["--noprofile", "--norc", "-p", ...shell.args] : shell.args;
	const inner = [shell.shell, ...args, command].map(sq).join(" ");
	if (!startupToken) return inner;
	// Write startupToken on inherited FD 3 once the OS sandbox runner has applied its policy and launched
	// `/bin/sh`, then close FD 3 before exec'ing the user shell so the child cannot forge or silence it.
	const shim = 'printf "%s\\n" "$1" >&3 2>/dev/null; exec 3>&-; shift; exec "$@"';
	return `/bin/sh -c ${sq(shim)} _ ${sq(startupToken)} ${inner}`;
}

function bwrapPath(): string | undefined {
	return ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].find((p) => existsSync(p));
}

/** Linux (requires bubblewrap): whole FS read-only, writable roots bound rw, network isolated by default. */
function bwrapWrap(
	bwrap: string,
	command: string,
	cwd: string,
	networkAllowed: boolean,
	sensitiveReadAllowed: boolean,
	toolConfigRoots: string[],
	oneTimeWriteRoots: string[],
	oneTimeWriteFiles: string[],
	shellPath?: string,
	startupToken?: string,
): string {
	if (oneTimeWriteRoots.length > 0 || oneTimeWriteFiles.length > 0) {
		throw new VinciSandboxGrantError(
			"Bubblewrap cannot enforce one-time delete/write access to isolated target paths without exposing their parent directory; nothing was started. Keep confinement enabled and use /allow-directory only for a deliberate session grant.",
		);
	}
	const roots = [...vinciWritableRoots(cwd), ...toolConfigRoots];
	// Bubblewrap mounts cannot deny the creation of a missing child while its parent is writable.
	// Refuse that broad scope instead of silently losing independent startup/credential protection.
	const missingProtection = vinciSensitiveNoWrite(cwd).find(
		(path) => !existsSync(path) && roots.some((root) => path === root || path.startsWith(root + sep)),
	);
	if (missingProtection)
		throw new Error(
			`Bubblewrap cannot protect the absent sensitive path "${missingProtection}" under this write scope. Grant a narrower directory instead.`,
		);
	const files = scopedPaths(cwd, true);
	const missingFile = files.find((path) => !existsSync(path));
	if (missingFile)
		throw new Error(
			`Bubblewrap cannot bind a new explicit file grant "${missingFile}" because the file does not exist. Create the intended file before retrying; widening file access will not help.`,
		);
	const binds = roots
		.filter((r) => existsSync(r))
		.map((r) => `--bind ${sq(r)} ${sq(r)}`)
		.join(" ");
	// Re-bind the credential dirs READ-ONLY after the rw binds (later binds win) so ~/.ssh etc. stay
	// unwritable even when a writable root (e.g. $HOME as cwd) covers them.
	const roBinds = vinciBwrapReadOnlyPaths(cwd)
		.map((r) => `--ro-bind ${sq(r)} ${sq(r)}`)
		.join(" ");
	const hiddenReads = sensitiveReadAllowed
		? ""
		: vinciSensitiveNoRead(cwd)
				.map((path) => {
					try {
						return statSync(path).isDirectory()
							? `--tmpfs ${sq(path)} --remount-ro ${sq(path)}`
							: `--ro-bind /dev/null ${sq(path)}`;
					} catch {
						return "";
					}
				})
				.filter(Boolean)
				.join(" ");
	const network = networkAllowed ? "" : "--unshare-net";
	const fileBinds = files.map((path) => `--bind ${sq(path)} ${sq(path)}`).join(" ");
	// A write-only file grant must not disclose a read-locked credential. The read masks remain last.
	return `${bwrap} ${network} --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp ${binds} ${roBinds} ${fileBinds} ${hiddenReads} --chdir ${sq(cwd)} ${shellInvocation(command, shellPath, startupToken)}`;
}

/**
 * Plan the OS-sandboxed invocation for a command, optionally attaching per-invocation kernel denial
 * markers (`trackDenials`) and FD-3 startup verification tokens (`trackStartup`).
 */
export function vinciSandboxPlan(
	command: string,
	cwd: string,
	shellPath?: string,
	options: VinciSandboxPlanOptions = {},
): VinciSandboxInvocation {
	if (!vinciSandboxEnabled()) return { command };
	const writeGrant = unwrapWriteGrant(command, cwd);
	const granted = unwrapSecurityGrant(writeGrant.command, cwd);
	const toolConfigRoots = granted.toolConfigRoots.filter((path) => canonicalWritePath(path) === path);
	const startupToken = options.trackStartup ? randomBytes(16).toString("hex") : undefined;

	if (process.platform === "darwin" && existsSync(SEATBELT)) {
		const denialMarker = options.trackDenials ? `vinci-deny-${randomBytes(16).toString("hex")}` : undefined;
		return {
			command: `${SEATBELT} -p ${sq(seatbeltProfile(cwd, granted.networkAllowed, granted.sensitiveReadAllowed, toolConfigRoots, writeGrant.oneTimeWriteRoots, writeGrant.oneTimeWriteFiles, denialMarker))} ${shellInvocation(granted.command, shellPath, startupToken)}`,
			backend: "seatbelt",
			denialMarker,
			startupToken,
		};
	}
	if (process.platform === "linux") {
		const bwrap = bwrapPath();
		if (bwrap) {
			return {
				command: bwrapWrap(
					bwrap,
					granted.command,
					cwd,
					granted.networkAllowed,
					granted.sensitiveReadAllowed,
					toolConfigRoots,
					writeGrant.oneTimeWriteRoots,
					writeGrant.oneTimeWriteFiles,
					shellPath,
					startupToken,
				),
				backend: "bwrap",
				startupToken,
			};
		}
	}
	throw new Error(
		`Vinci disabled bash because no enforceable OS sandbox is available. ${getSandboxRecoveryGuidance("no enforceable OS sandbox")!.nextStep}`,
	);
}

export interface VinciSeatbeltMonitor {
	waitReady(): Promise<boolean>;
	finish(inspectOnMiss: boolean): Promise<{ sandboxDenied?: boolean; sandboxDenialReason?: VinciSandboxDenialReason }>;
	stop(): void;
}

/**
 * Live per-invocation macOS Seatbelt denial monitor backed by `/usr/bin/log stream` and a causal
 * `/bin/test` fence rule. Avoids `log show`'s async `logd` flush race and buffer caps by watching
 * kernel `Sandbox` events live, stopping immediately on the first match, and only returning
 * `sandboxDenied: false` if the post-exit fence event itself arrives on the stream.
 */
export function vinciStartSeatbeltMonitor(denialMarker: string): VinciSeatbeltMonitor | undefined {
	if (process.platform !== "darwin" || !/^vinci-deny-[a-f0-9]{32}$/.test(denialMarker) || !existsSync(SEATBELT)) {
		return undefined;
	}
	const fenceMarker = `vinci-fence-${randomBytes(16).toString("hex")}`;
	const proc = spawn(
		"/usr/bin/log",
		[
			"stream",
			"--style",
			"ndjson",
			"--predicate",
			`processID == 0 AND sender == "Sandbox" AND (eventMessage CONTAINS "${denialMarker}" OR eventMessage CONTAINS "${fenceMarker}")`,
		],
		{ stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin" } },
	);

	let buffer = "";
	let ready = false;
	let matched = false;
	let fenced = false;
	let closed = false;
	let resolveReady!: (ok: boolean) => void;
	let resolveFence!: (ok: boolean) => void;
	const readyPromise = new Promise<boolean>((resolvePromise) => {
		resolveReady = resolvePromise;
	});
	const fencePromise = new Promise<boolean>((resolvePromise) => {
		resolveFence = resolvePromise;
	});

	const stop = () => {
		if (closed) return;
		closed = true;
		try {
			proc.kill("SIGKILL");
		} catch {}
		proc.stdout?.destroy();
		proc.stderr?.destroy();
	};

	const onClose = () => {
		closed = true;
		resolveReady(false);
		resolveFence(false);
	};
	proc.on("exit", onClose);
	proc.on("error", onClose);

	proc.stdout?.on("data", (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		let newlineIndex = buffer.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = buffer.slice(0, newlineIndex).trim();
			buffer = buffer.slice(newlineIndex + 1);
			newlineIndex = buffer.indexOf("\n");
			if (!line) continue;
			if (!ready && (line.startsWith("Filtering the log data") || line.startsWith("{"))) {
				ready = true;
				resolveReady(true);
				if (!line.startsWith("{")) continue;
			}
			if (!line.startsWith("{")) continue;
			let parsed: { processID?: unknown; eventMessage?: unknown; senderImagePath?: unknown };
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			if (
				parsed.processID !== 0 ||
				typeof parsed.eventMessage !== "string" ||
				typeof parsed.senderImagePath !== "string" ||
				!parsed.senderImagePath.endsWith("/Sandbox")
			) {
				continue;
			}
			if (parsed.eventMessage.includes(denialMarker)) {
				matched = true;
				stop();
				resolveFence(true);
				return;
			}
			if (parsed.eventMessage.includes(fenceMarker)) {
				fenced = true;
				stop();
				resolveFence(true);
				return;
			}
		}
	});

	const waitWithTimeout = (promise: Promise<boolean>, timeoutMs: number): Promise<boolean> =>
		new Promise((resolveWait) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				resolveWait(false);
			}, timeoutMs);
			promise.then(
				(value) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolveWait(value);
				},
				() => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolveWait(false);
				},
			);
		});

	return {
		waitReady: () => waitWithTimeout(readyPromise, 1000),
		finish: async (inspectOnMiss: boolean) => {
			if (matched) {
				stop();
				return { sandboxDenied: true, sandboxDenialReason: "policy" };
			}
			if (!inspectOnMiss || !ready || closed) {
				stop();
				return {};
			}
			const fenceProfile = `(version 1) (allow default) (deny file-read-metadata (literal "/dev/null") (with message "${fenceMarker}"))`;
			const fenceChild = execFile(
				SEATBELT,
				["-p", fenceProfile, "/bin/test", "-e", "/dev/null"],
				{ timeout: 1000, env: { PATH: "/usr/bin:/bin" } },
				() => {},
			);
			await waitWithTimeout(fencePromise, 1000);
			try {
				fenceChild.kill("SIGKILL");
			} catch {}
			stop();
			if (matched) return { sandboxDenied: true, sandboxDenialReason: "policy" };
			if (fenced) return { sandboxDenied: false };
			return {};
		},
		stop,
	};
}

/**
 * Wrap a shell command so its filesystem writes stay inside the writable-root set (see the module
 * header and vinciWritableRoots): scoped project/directory grants, private temp, build caches and
 * the backend's writable /dev, with credential/startup paths independently protected.
 *
 * Returns the command UNCHANGED only when the sandbox is switched OFF — either this is not Vinci
 * (VINCI_CODE unset) or the VINCI_NO_SANDBOX=1 developer bypass is set.
 *
 * When the sandbox is ON but no enforceable backend exists — no seatbelt on darwin, no bwrap on
 * linux, or any other platform — this THROWS and the bash tool is dead for the session. That is
 * FAIL CLOSED, deliberately: running unconfined is the exact outcome this layer exists to prevent,
 * and the permission guard cannot cover for it because it depends on the user reading a prompt.
 *
 * The cost of failing closed is a user whose bash silently stops working, so `vinci/install.sh`
 * warns at install time when bubblewrap is missing, checking the same paths bwrapPath() accepts.
 */
export function vinciSandboxWrap(command: string, cwd: string, shellPath?: string): string {
	return vinciSandboxPlan(command, cwd, shellPath).command;
}

/** Remove ambient execution hooks and grant-control material before any local child starts. */
export function vinciSandboxChildEnv(environment: NodeJS.ProcessEnv, stripAmbientSecrets = true): NodeJS.ProcessEnv {
	const env = { ...environment };
	if (process.env.VINCI_CODE !== "1") return env;
	for (const key of Object.keys(env)) {
		if (
			(stripAmbientSecrets &&
				/(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_?SECRET|AUTH)(?:$|_)/i.test(
					key,
				)) ||
			/^(?:VINCI_SECURITY_|VINCI_SANDBOX_|BASH_FUNC_|LD_|DYLD_)/.test(key) ||
			["BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS"].includes(key)
		)
			delete env[key];
	}
	if (vinciSandboxEnabled()) env.TMPDIR = processTemp();
	if (vinciSandboxEnabled()) {
		// First-run caches must not need a writable HOME just to create their parent directories.
		env.XDG_CACHE_HOME ??= join(processTemp(), "cache");
		if (env.NPM_CONFIG_CACHE === undefined && env.npm_config_cache === undefined)
			env.npm_config_cache = join(processTemp(), "npm");
	}
	return env;
}

/** Default local structured mutations use the same native policy as bash, including filesystem
 * resolution at the actual write. Extension-supplied operations remain a trusted extension surface. */
export async function vinciSandboxWriteFile(
	path: string,
	content: string,
	cwd: string,
	createParents: boolean,
	signal?: AbortSignal,
): Promise<void> {
	try {
		await writeSandboxedFile(path, content, cwd, createParents, signal);
	} catch (error) {
		if (signal?.aborted) throw error;
		const diagnostic = error instanceof Error ? error.message : String(error);
		const target = canonicalWritePath(path);
		const protectedPath =
			!!target && vinciSensitiveNoWrite(cwd).some((root) => target === root || target.startsWith(root + sep));
		// [vinci] Match diagnostics against both the literal shell path (which symlinked roots like
		// macOS /var/folders or /tmp keep unresolved in bash errors) and the canonical target path.
		const diagnosticPaths = [...new Set([target, path, unresolvedAbsolute(path)].filter(Boolean))];
		const pathScopeRefused =
			!!target &&
			!/^\s*(?:bwrap|bubblewrap|sandbox-exec):/im.test(diagnostic) &&
			diagnostic
				.split("\n")
				.some(
					(line) =>
						/permission denied|operation not permitted|read-only file system|\b(?:EACCES|EPERM)\b/i.test(line) &&
						diagnosticPaths.some(
							(candidate) =>
								line.includes(`"${candidate}"`) ||
								line.includes(`'${candidate}'`) ||
								line.includes(`${candidate}:`),
						),
				) &&
			!vinciSandboxWriteGranted(cwd, path);
		const recovery = getSandboxRecoveryGuidance(diagnostic, { sandbox: true, pathScopeRefused, protectedPath });
		throw new Error(
			`Vinci could not write "${path}" inside its scoped sandbox: ${diagnostic}. ${recovery!.nextStep}`,
			{
				cause: error,
			},
		);
	}
}

async function writeSandboxedFile(
	path: string,
	content: string,
	cwd: string,
	createParents: boolean,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const script = `${createParents ? `/bin/mkdir -p -- ${sq(dirname(path))} && ` : ""}/bin/cat > ${sq(path)}`;
	let authorizedScript = script;
	const target = canonicalWritePath(path);
	if (
		target &&
		scopedPaths(cwd, true).includes(target) &&
		vinciSensitiveNoRead(cwd).some((root) => target === root || target.startsWith(root + sep))
	) {
		// This fixed writer receives new bytes on stdin and never reads the existing file. Its exact
		// file authority must work without making arbitrary Bash code able to read a locked store.
		process.env.VINCI_SECURITY_NONCE ??= randomBytes(32).toString("hex");
		const id = randomBytes(16).toString("hex");
		const signature = createHmac("sha256", process.env.VINCI_SECURITY_NONCE)
			.update(`${cwd}\0${id}\0read\0${script}`)
			.digest("hex");
		authorizedScript = `# vinci-security-grant:${id}:read:${signature}\n${script}`;
	}
	const command = vinciSandboxWrap(authorizedScript, cwd);
	const shell = getShellConfig();
	const child = spawn(shell.shell, ["--noprofile", "--norc", "-p", ...shell.args, command], {
		cwd,
		env: vinciSandboxChildEnv(process.env),
		detached: true,
		stdio: ["pipe", "ignore", "pipe"],
	});
	let diagnostic = "";
	child.stderr.on("data", (chunk: Buffer) => {
		diagnostic = (diagnostic + chunk.toString()).slice(0, 65536);
	});
	child.stdin.on("error", () => {});
	const stop = () => {
		if (child.pid) killProcessTree(child.pid);
	};
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		stop();
	}, 30_000);
	signal?.addEventListener("abort", stop, { once: true });
	try {
		if (signal?.aborted) stop();
		child.stdin.end(content);
		const exitCode = await waitForChildProcess(child);
		if (signal?.aborted) throw new Error("Operation aborted");
		if (timedOut) throw new Error("Sandbox writer timed out after 30 seconds");
		if (exitCode !== 0) throw new Error(diagnostic.trim() || "writer did not complete");
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
	}
}
