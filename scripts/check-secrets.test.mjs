import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ROOT, isAllowlisted, loadTokenPatterns, main, scanDiff, scanText } from "./check-secrets.mjs";

// The pre-commit scanner's detection set is DERIVED from TOKEN_PATTERNS (see check-secrets.mjs),
// so a shape added to the masker must land here too — and this file proves it, per shape, down to
// the pattern that carries it. Fixture tokens are built by RUNTIME CONCATENATION: the committed
// source never contains a contiguous key shape (the concatenation breaks the pattern), and no
// live-looking key is committed. Where a literal marker is needed for the allowlist checks it is
// the repo's own TESTONLY convention.
const SHAPES = [
	["Replicate r8_", "r8_" + "aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV5wX6"],
	["PyPI upload pypi-", "pypi-" + "AgEIcHlwaS5vcmc" + "aB1cD2eF3gH4iJ5kL6mN7oP8qR9s"],
	["Google OAuth ya29.", "ya29." + "aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV5wX6"],
	["Together tgp_v1_", "tgp_v1_" + "aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV5"],
];

function matchingPatternIndices(token) {
	return loadTokenPatterns()
		.map((pattern, index) => (pattern.test(token) ? index : -1))
		.filter((index) => index >= 0);
}

test("each new credential shape is caught by a load-bearing derived pattern", () => {
	for (const [name, token] of SHAPES) {
		const indices = matchingPatternIndices(token);
		assert.ok(indices.length >= 1, `${name}: no derived pattern matches the shape`);
		// Discrimination: disabling exactly the matching pattern must un-catch the shape — that is
		// what makes THIS pattern (not a neighboring one) the load-bearing detector.
		for (const index of indices) {
			process.env.CHECK_SECRETS_DISABLE_PATTERN = String(index);
			try {
				const remaining = matchingPatternIndices(token);
				assert.deepEqual(
					remaining,
					indices.filter((candidate) => candidate !== index),
					`${name}: disabling pattern ${index} did not un-catch the shape`,
				);
			} finally {
				delete process.env.CHECK_SECRETS_DISABLE_PATTERN;
			}
		}
	}
});

test("the scanner catches an unmarked leak line carrying each new shape", () => {
	for (const [name, token] of SHAPES) {
		const line = `command failed with token=${token} in the output`;
		assert.ok(!isAllowlisted(line), `${name}: the fixture line must not be allowlisted by accident`);
		const hits = scanText(line);
		assert.equal(hits.length, 1, `${name}: an unmarked leak line must be flagged`);
		assert.equal(hits[0].line, 1);
	}
});

test("a TESTONLY-marked fixture line stays allowlisted (the repo's test-vector convention)", () => {
	for (const [name, token] of SHAPES) {
		const marked = `test fixture token=${token.slice(0, 5)}TESTONLY${token.slice(5)} end`;
		assert.ok(isAllowlisted(marked), `${name}: the TESTONLY marker must allowlist the line`);
		assert.deepEqual(scanText(marked), [], `${name}: a TESTONLY line must not be flagged`);
	}
});

test("benign prose look-alikes are not flagged through the full scan pipeline", () => {
	for (const line of [
		"add the pypi-requirements extra to the test dependencies",
		"the pypi-package-manager-tooling flag is long but it is prose",
		"the r8_ prefix identifies Replicate tokens",
		"the ya29. prefix identifies Google access tokens",
		"the tgp_v1_ prefix identifies Together tokens",
		`short prefix run: r8_${"aB1cD2eF3"} and tgp_v1_${"aB1cD2eF3"} stay plain words`,
	]) {
		assert.deepEqual(scanText(line), [], `benign line flagged: ${line}`);
	}
});

test("an invalid CHECK_SECRETS_DISABLE_PATTERN value refuses rather than scanning stale", () => {
	process.env.CHECK_SECRETS_DISABLE_PATTERN = "not-a-number";
	try {
		assert.throws(() => loadTokenPatterns(), /not a valid pattern index/);
	} finally {
		delete process.env.CHECK_SECRETS_DISABLE_PATTERN;
	}
});

test("--diff scans committed changes made with hooks disabled and ignores clean/allowlisted/deleted lines", () => {
	const repoDir = mkdtempSync(join(tmpdir(), "check-secrets-diff-"));
	const git = (args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
	const runMain = (argv) => {
		let output = "";
		const code = main(argv, {
			cwd: repoDir,
			out: {
				write(chunk) {
					output += chunk;
				},
			},
		});
		return { code, output };
	};
	try {
		git(["init", "-q"]);
		git(["config", "user.email", "test@example.com"]);
		git(["config", "user.name", "Test"]);
		writeFileSync(join(repoDir, "clean.ts"), "export const ok = 1;\n");
		git(["add", "clean.ts"]);
		git(["commit", "-q", "-m", "base", "--no-verify"]);
		const baseSha = git(["rev-parse", "HEAD"]);

		// Clean commit with allowlisted + synthetic filler passes
		const synthetic = "r8_" + "a".repeat(32);
		const allowlisted = `const x = "r8_${"aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV5wX6"}"; // TESTONLY`;
		writeFileSync(join(repoDir, "safe.ts"), `export const s = "${synthetic}";\n${allowlisted}\n`);
		git(["add", "safe.ts"]);
		git(["commit", "-q", "-m", "safe", "--no-verify"]);
		const safeSha = git(["rev-parse", "HEAD"]);

		const cleanRes = runMain(["--diff", `${baseSha}...${safeSha}`]);
		assert.equal(cleanRes.code, 0);
		assert.match(cleanRes.output, /no secrets detected in diff/);

		// Commit with hooks skipped containing a real-shaped token is caught (without printing secret value)
		const leak = "gh" + "p_" + "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8";
		writeFileSync(join(repoDir, "leak.ts"), `export const a = 1;\nexport const tok = "${leak}";\n`);
		git(["add", "leak.ts"]);
		git(["commit", "-q", "-m", "bypass hooks", "--no-verify"]);
		const leakSha = git(["rev-parse", "HEAD"]);

		const leakRes = runMain(["--diff", baseSha, leakSha]);
		assert.equal(leakRes.code, 1);
		assert.match(leakRes.output, /leak\.ts:2: rejected diff change/);
		assert.ok(!leakRes.output.includes(leak), "scanner output must never echo the secret value");

		// Removing the leaked line in a follow-up diff passes
		writeFileSync(join(repoDir, "leak.ts"), "export const a = 1;\n");
		git(["add", "leak.ts"]);
		git(["commit", "-q", "-m", "remove leak", "--no-verify"]);
		const fixedSha = git(["rev-parse", "HEAD"]);

		const fixedRes = runMain(["--diff", leakSha, fixedSha]);
		assert.equal(fixedRes.code, 0);

		// Non-ASCII / quoted filenames and lines starting with ++ are still scanned accurately
		writeFileSync(join(repoDir, "café.ts"), `++ "${leak}"\n++b/evil\n++ ${leak}\n`);
		git(["add", "café.ts"]);
		git(["commit", "-q", "-m", "non-ascii and plusplus", "--no-verify"]);
		const cafeSha = git(["rev-parse", "HEAD"]);
		const cafeRes = runMain(["--diff", fixedSha, cafeSha]);
		assert.equal(cafeRes.code, 1);
		assert.match(cafeRes.output, /café\.ts:1: rejected diff change/);
		assert.match(cafeRes.output, /café\.ts:3: rejected diff change/);

		// Deleting or renaming without new secrets passes
		git(["rm", "-q", "café.ts"]);
		git(["mv", "safe.ts", "renamed safe.ts"]);
		git(["commit", "-q", "-m", "rm and rename", "--no-verify"]);
		const rmSha = git(["rev-parse", "HEAD"]);
		assert.equal(runMain(["--diff", cafeSha, rmSha]).code, 0);

		// Invalid args, empty ranges, >2 refs, unknown flags, and unknown refs fail closed
		assert.throws(() => runMain(["--diff"]), /requires <base> <head>/);
		assert.throws(() => runMain(["--diff", "a", "b", "c"]), /requires <base> <head>/);
		assert.throws(() => runMain(["--diff", "--cached"]), /invalid --diff ref/);
		assert.throws(() => runMain(["--diff", "..."]), /invalid --diff range/);
		assert.throws(() => runMain(["--diff", "HEAD..."]), /invalid --diff range/);
		assert.throws(() => runMain(["--diff", "...HEAD"]), /invalid --diff range/);
		assert.throws(() => runMain(["--dif"]), /unknown argument/);
		assert.throws(() => runMain(["--diff", "nonexistent-ref-123", "HEAD"]), /could not read git diff/);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test("scanDiff unquotes escaped +++ paths and keeps hunk line numbers accurate across ++ lines", () => {
	const leak = "gh" + "p_" + "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8";
	const rawDiff = [
		'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
		'--- "a/caf\\303\\251.ts"',
		'+++ "b/caf\\303\\251.ts"',
		"@@ -1,0 +1,4 @@",
		`+++ ${leak}`,
		`+++b/trick`,
		`+ok`,
		`+${leak}`,
	].join("\n");
	assert.deepEqual(scanDiff(rawDiff), [
		{ file: "café.ts", line: 1 },
		{ file: "café.ts", line: 4 },
	]);
});

test("CI workflow runs check-secrets unit tests and --diff scan unconditionally in check job", () => {
	const yml = readFileSync(join(ROOT, ".github/workflows/vinci-tests.yml"), "utf8");
	const lines = yml.split("\n");
	const checkIdx = lines.indexOf("  check:");
	assert.notEqual(checkIdx, -1, "check job must exist in vinci-tests.yml");
	const nextJob = lines.findIndex((line, i) => i > checkIdx && /^  [a-z0-9-]+:/i.test(line));
	const checkBlock = lines.slice(checkIdx, nextJob === -1 ? undefined : nextJob).join("\n");

	assert.match(checkBlock, /fetch-depth:\s*0/, "check job must fetch history for --diff");
	assert.match(checkBlock, /node --test scripts\/check-secrets\.test\.mjs/, "check job must run check-secrets tests");
	assert.match(checkBlock, /node scripts\/check-secrets\.mjs --diff /, "check job must run check-secrets --diff");

	for (const stepName of ["Run check-secrets unit tests", "Scan changed lines for secrets"]) {
		const stepStart = lines.findIndex((line, i) => i > checkIdx && line === `      - name: ${stepName}`);
		assert.notEqual(stepStart, -1, `Require ${stepName} step in check job`);
		const stepEnd = lines.findIndex((line, i) => i > stepStart && /^ {0,6}\S/.test(line));
		const stepBlock = lines.slice(stepStart, stepEnd === -1 ? undefined : stepEnd);
		assert.ok(!stepBlock.some((line) => /^ {8}if:/.test(line)), `${stepName} must run unconditionally`);
		assert.ok(!stepBlock.some((line) => /^ {8}continue-on-error:/.test(line)), `${stepName} must propagate failure`);
	}
});
