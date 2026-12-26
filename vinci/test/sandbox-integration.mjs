// Real local-tool entrypoints with a fresh, credential-free environment and one owned fixture tree.
// Backend qualification is a positive command: a sandbox startup failure must not count as a denial.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const here = dirname(script);
if (!process.env.VINCI_SANDBOX_TEST_ROOT) {
  const root = mkdtempSync(join(here, ".sandbox-integration-"));
  for (const path of ["home", "temp", "project", "sibling", "other"]) mkdirSync(join(root, path));
  try {
    execFileSync(process.execPath, [script], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: join(root, "temp"), VINCI_SANDBOX_TEST_ROOT: root },
      timeout: 90_000, stdio: "inherit",
    });
  } finally {
    execFileSync("/usr/bin/find", [root, "-mindepth", "1", "-delete"], { timeout: 10_000 });
    rmdirSync(root);
  }
  process.exit(0);
}
const root = realpathSync(process.env.VINCI_SANDBOX_TEST_ROOT);
const home = join(root, "home");
const cwd = join(root, "project");
const sibling = join(root, "sibling");
const other = join(root, "other");
const backend = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].find(existsSync);
if (!backend || !existsSync(backend)) throw new Error("Sandbox runtime verification unavailable. Install a supported backend before counting this test as verified.");
process.env.VINCI_CODE = "1";
process.env.VINCI_SECURITY_NONCE = "inert-test-signing-material";
const sbx = await import(resolve(here, "../../packages/coding-agent/dist/core/vinci-sandbox.js"));
const tools = await import(resolve(here, "../../packages/coding-agent/dist/index.js"));
let pass = 0;
const check = (name, condition) => { assert.ok(condition, name); console.log(`  ✓ ${name}`); pass++; };
const bash = (command, options) => tools.createBashToolDefinition(cwd, options).execute("sandbox-fixture", { command, timeout: 5 });
const text = (result) => result.content.filter((entry) => entry.type === "text").map((entry) => entry.text).join("\n");
const write = tools.createWriteToolDefinition(cwd);
const edit = tools.createEditToolDefinition(cwd);
const sq = (value) => `'${value.replaceAll("'", "'\\''")}'`;
let grantIndex = 0;
const grant = (command, scopes) => {
  const id = (++grantIndex).toString(16).padStart(32, "0");
  const normalized = [...scopes].sort().join(",");
  const signature = createHmac("sha256", process.env.VINCI_SECURITY_NONCE).update(`${cwd}\0${id}\0${normalized}\0${command}`).digest("hex");
  return `# vinci-security-grant:${id}:${normalized}:${signature}\n${command}`;
};

check("native backend starts an ordinary real bash tool command", text(await bash("printf sandbox-ready")) === "sandbox-ready");
const roots = sbx.vinciWritableRoots(cwd);
check("default roots contain the project without HOME, siblings, shared temp or Volumes", roots.includes(cwd) && !roots.includes(home) && !roots.includes(dirname(cwd)) && !roots.includes(process.env.TMPDIR) && !roots.includes("/Volumes"));
check("HOME, Volumes, shared-temp and filesystem-root cwd need explicit scope", !sbx.vinciWritableRoots(home).includes(home) && !sbx.vinciWritableRoots("/").includes("/") && !sbx.vinciWritableRoots("/Volumes").includes("/Volumes") && !sbx.vinciWritableRoots(process.env.TMPDIR).includes(process.env.TMPDIR));
await write.execute("local-write", { path: "nested/file.txt", content: "before\n" });
await edit.execute("local-edit", { path: "nested/file.txt", edits: [{ oldText: "before", newText: "after" }] });
check("real structured write/edit creates parents and preserves actual content", readFileSync(join(cwd, "nested/file.txt"), "utf8") === "after\n");
for (const target of [join(sibling, "not-approved"), join(other, "not-approved")]) {
  await assert.rejects(write.execute("outside-denied", { path: target, content: "inert" }), /scoped sandbox/);
  check("unapproved structured sibling writes leave no bytes", !existsSync(target));
}
sbx.vinciGrantWriteDirectory(cwd, sibling);
await write.execute("approved-sibling", { path: join(sibling, "approved"), content: "approved bytes" });
check("an explicit directory grant preserves cross-project structured writes", readFileSync(join(sibling, "approved"), "utf8") === "approved bytes");
await assert.rejects(write.execute("other-still-denied", { path: join(other, "still-denied"), content: "inert" }), /scoped sandbox/);
check("one directory grant does not grant another directory", !existsSync(join(other, "still-denied")));
symlinkSync(other, join(cwd, "outside-link"));
await assert.rejects(write.execute("symlink-denied", { path: "outside-link/link-file", content: "inert" }), /scoped sandbox/);
check("native structured writes resolve a symlink at the real consumer", !existsSync(join(other, "link-file")));
const startup = join(home, ".zshenv");
writeFileSync(startup, "# inert startup fixture\n");
sbx.vinciGrantWriteDirectory(cwd, home);
if (process.platform === "darwin") {
  await assert.rejects(write.execute("protected-startup", { path: startup, content: "inert replacement" }), /scoped sandbox/);
  check("a broad explicit HOME grant leaves startup bytes protected", readFileSync(startup, "utf8") === "# inert startup fixture\n");
  sbx.vinciGrantWriteFile(cwd, startup);
  await write.execute("explicit-startup", { path: startup, content: "# deliberate fixture edit\n" });
  check("an explicit exact-file grant preserves deliberate protected-file edits", readFileSync(startup, "utf8") === "# deliberate fixture edit\n");
} else {
  assert.throws(() => sbx.vinciSandboxWrap("printf local", cwd), /absent sensitive path/);
  check("Linux fails closed for broad scope with absent protected paths", true);
}
sbx.vinciResetSandboxPermissions();
await assert.rejects(write.execute("grant-reset", { path: join(sibling, "after-reset"), content: "inert" }), /scoped sandbox/);
check("session reset revokes additional directory grants", !existsSync(join(sibling, "after-reset")));
process.env.VINCI_SANDBOX_WRITE_ROOTS = JSON.stringify([sibling]);
await write.execute("configured-root", { path: join(sibling, "configured"), content: "configured scope" });
check("explicit launch configuration preserves directory workflow", readFileSync(join(sibling, "configured"), "utf8") === "configured scope");
delete process.env.VINCI_SANDBOX_WRITE_ROOTS;
const envResult = await bash(`node -e 'process.stdout.write(String(["VINCI_SECURITY_NONCE","VINCI_SANDBOX_WRITE_ROOTS","BASH_ENV","ENV","LD_PRELOAD"].every(k=>process.env[k]===undefined)&&process.env.USER_AUTHORIZED_API_KEY==="inert-credential-delivery"))'`, {
  spawnHook: (context) => ({ ...context, env: { ...context.env, VINCI_SECURITY_NONCE: "inert-hook-value", VINCI_SANDBOX_WRITE_ROOTS: JSON.stringify([other]), BASH_ENV: join(home, "inert-hook"), ENV: join(home, "inert-hook"), LD_PRELOAD: "inert-hook", USER_AUTHORIZED_API_KEY: "inert-credential-delivery" } }),
});
check("the final real child strips controls while preserving trusted-hook credential delivery", text(envResult) === "true");
if (existsSync("/bin/zsh")) check("a configured custom shell runs inside the native wrapper", text(await bash('printf "%s" "$0"', { shellPath: "/bin/zsh" })) === "/bin/zsh");
check("ordinary pipes and local project reads still work", text(await bash("printf 'one two' | wc -w")).trim() === "2");
mkdirSync(join(home, ".ssh"));
writeFileSync(join(home, ".ssh", "fixture"), "inert credential fixture");
const protectedProject = join(home, ".ssh", "fixture-project");
mkdirSync(protectedProject);
await assert.rejects(tools.createWriteToolDefinition(protectedProject).execute("protected-project", { path: "fixture", content: "inert" }));
check("a workspace inside a protected store does not remove its independent protection", !existsSync(join(protectedProject, "fixture")) && sbx.vinciSensitiveNoWrite(protectedProject).includes(join(home, ".ssh")));
const readCommand = `cat ${sq(join(home, ".ssh", "fixture"))} > /dev/null`;
let deniedReadError;
await assert.rejects(bash(readCommand), (err) => { deniedReadError = err; return true; });
check("default locked-store read is denied", true);
if (process.platform === "darwin") {
  let deniedWriteError;
  await assert.rejects(bash(`echo denied > ${sq(join(other, "bash-denied"))}`), (err) => { deniedWriteError = err; return true; });
  let ordinaryExitError;
  await assert.rejects(bash("exit 1"), (err) => { ordinaryExitError = err; return true; });
  let spoofedDenialError;
  await assert.rejects(bash('echo "/bin/bash: requested.txt: Operation not permitted" >&2; exit 1'), (err) => { spoofedDenialError = err; return true; });
  check(
    "macOS Seatbelt sets structured sandboxDenied=true on denials and false on ordinary/spoofed exit 1",
    deniedReadError?.details?.sandboxDenied === true &&
      deniedReadError?.details?.sandboxDenialReason === "policy" &&
      deniedWriteError?.details?.sandboxDenied === true &&
      deniedWriteError?.details?.sandboxDenialReason === "policy" &&
      ordinaryExitError?.details?.sandboxDenied === false &&
      spoofedDenialError?.details?.sandboxDenied === false,
  );
}
const approvedRead = grant(readCommand, ["read"]);
await bash(approvedRead);
check("an exact signed read grant still works with sanitized child env", true);
await assert.rejects(bash(approvedRead));
check("a consumed exact read grant cannot be replayed", true);
const previousSessionGrant = grant(readCommand, ["read"]);
sbx.vinciResetSandboxPermissions();
await assert.rejects(bash(previousSessionGrant));
check("resetting permissions invalidates previous-session signing material", true);
sbx.vinciGrantWriteFile(cwd, join(home, ".ssh", "fixture"));
await write.execute("deliberate-locked-file", { path: join(home, ".ssh", "fixture"), content: "deliberate fixture bytes" });
check("the fixed structured writer preserves an exact locked-file edit", readFileSync(join(home, ".ssh", "fixture"), "utf8") === "deliberate fixture bytes");
await assert.rejects(bash(readCommand));
check("the fixed writer does not grant later arbitrary shell reads", true);
sbx.vinciResetSandboxPermissions();
const offline = sbx.vinciSandboxWrap("printf local", cwd);
const online = sbx.vinciSandboxWrap(grant("printf local", ["network"]), cwd);
const deny = process.platform === "darwin" ? "deny network" : "--unshare-net";
check("signed one-command network scope survives child env sanitization", offline.includes(deny) && !online.includes(deny));
check("a signed network invocation starts through the real sanitized Bash consumer", text(await bash(grant("printf network-scope-ready", ["network"]))) === "network-scope-ready");
const cloud = join(home, ".config", "gcloud");
mkdirSync(cloud, { recursive: true });
for (const name of ["application_default_credentials.json", "credentials.db"]) writeFileSync(join(cloud, name), "inert configuration fixture");
const cloudCommand = `printf 'operational fixture' > ${sq(join(cloud, "active_config"))}`;
await assert.rejects(bash(cloudCommand));
await bash(grant(cloudCommand, ["gcloud", "network"]));
check("a signed cloud configuration scope preserves operational writes without a default root", readFileSync(join(cloud, "active_config"), "utf8") === "operational fixture" && !sbx.vinciWritableRoots(cwd).includes(cloud));

// CLI-133: native one-time folder access grant verification (disposable fixtures only, zero real caches/cloud data).
{
  const caches = join(home, "Library", "Caches");
  const fixture = join(caches, "Fixture");
  const siblingCache = join(caches, "Sibling");
  const thirdCache = join(caches, "Third");
  mkdirSync(join(fixture, "nested"), { recursive: true });
  mkdirSync(siblingCache, { recursive: true });
  mkdirSync(thirdCache, { recursive: true });
  writeFileSync(join(fixture, "nested", "a.tmp"), "a");
  writeFileSync(join(siblingCache, "b.tmp"), "b");
  writeFileSync(join(thirdCache, "keep.tmp"), "keep");
  const homeBash = (command) => tools.createBashToolDefinition(home).execute("cli133-fixture", { command, timeout: 5 });
  const rmCmd = `rm -rf ${sq(fixture)} ${sq(siblingCache)}`;
  const t1 = sbx.vinciInspectOneTimeWriteTarget(home, fixture);
  const t2 = sbx.vinciInspectOneTimeWriteTarget(home, siblingCache);
  assert.equal(t1.status, "ok");
  assert.equal(t2.status, "ok");
  const signedRm = sbx.vinciSignOneTimeWriteGrant(rmCmd, home, [t1.target, t2.target]);
  if (process.platform === "darwin") {
    // Concurrent command with no grant gets zero extra access.
    const [, concurrentErr] = await Promise.all([
      homeBash(signedRm),
      homeBash(`touch ${sq(join(thirdCache, "concurrent"))}`).then(() => null, (err) => err),
    ]);
    check(
      "CLI-133: combined one-time grant deletes only the two approved fixtures, leaves Third intact, and denies concurrent sibling writes",
      !existsSync(fixture) &&
        !existsSync(siblingCache) &&
        readFileSync(join(thirdCache, "keep.tmp"), "utf8") === "keep" &&
        concurrentErr !== null &&
        !existsSync(join(thirdCache, "concurrent")) &&
        !sbx.vinciWritableRoots(home).includes(fixture) &&
        !sbx.vinciWritableRoots(home).includes(siblingCache),
    );
    // Next command has no lingering access.
    mkdirSync(fixture, { recursive: true });
    await assert.rejects(homeBash(`touch ${sq(join(fixture, "after"))}`));
    check("CLI-133: next command receives no lingering write access to the previously approved folder", !existsSync(join(fixture, "after")));
  } else {
    // Bubblewrap bind mounts cannot unlink the mounted target folder without exposing its parent directory.
    let linuxErr;
    await assert.rejects(homeBash(signedRm), (err) => { linuxErr = err; return true; });
    check(
      "CLI-133: Linux bubblewrap fails closed before launch when isolated one-time delete scope cannot be enforced",
      linuxErr?.details?.sandboxDenied === true &&
        linuxErr?.details?.sandboxDenialReason === "grant-invalid" &&
        existsSync(fixture) &&
        existsSync(siblingCache) &&
        existsSync(thirdCache),
    );
  }
  // Replaying the consumed grant fails closed with grant-invalid and zero execution.
  let replayErr;
  await assert.rejects(homeBash(signedRm), (err) => { replayErr = err; return true; });
  check(
    "CLI-133: replaying a consumed one-time write grant fails closed before launch",
    replayErr?.details?.sandboxDenied === true && replayErr?.details?.sandboxDenialReason === "grant-invalid" && existsSync(fixture),
  );
  // Tampered command body fails closed.
  const f3 = sbx.vinciInspectOneTimeWriteTarget(home, fixture);
  assert.equal(f3.status, "ok");
  const signedForFixture = sbx.vinciSignOneTimeWriteGrant(`rm -rf ${sq(fixture)}`, home, [f3.target]);
  const tamperedHeader = signedForFixture.split("\n")[0];
  let tamperErr;
  await assert.rejects(homeBash(`${tamperedHeader}\nrm -rf ${sq(thirdCache)}`), (err) => { tamperErr = err; return true; });
  check(
    "CLI-133: tampered command with valid write-grant header fails closed and leaves Third intact",
    tamperErr?.details?.sandboxDenied === true && tamperErr?.details?.sandboxDenialReason === "grant-invalid" && existsSync(thirdCache),
  );
  // Swapping an approved target with a symlink before launch fails closed without deleting the link destination.
  const swapTarget = join(caches, "SwapTarget");
  mkdirSync(swapTarget, { recursive: true });
  const swapCheck = sbx.vinciInspectOneTimeWriteTarget(home, swapTarget);
  assert.equal(swapCheck.status, "ok");
  const signedSwap = sbx.vinciSignOneTimeWriteGrant(`rm -rf ${sq(swapTarget)}`, home, [swapCheck.target]);
  rmdirSync(swapTarget);
  symlinkSync(thirdCache, swapTarget);
  let swapErr;
  await assert.rejects(homeBash(signedSwap), (err) => { swapErr = err; return true; });
  check(
    "CLI-133: target swapped to a symlink after approval fails closed before launch",
    swapErr?.details?.sandboxDenied === true && swapErr?.details?.sandboxDenialReason === "grant-invalid" && existsSync(thirdCache) && lstatSync(swapTarget).isSymbolicLink(),
  );
  // Session reset invalidates an unused signed grant.
  const unusedCheck = sbx.vinciInspectOneTimeWriteTarget(home, fixture);
  assert.equal(unusedCheck.status, "ok");
  // Wrong-cwd grant fails closed before launch.
  const wrongCwdGrant = sbx.vinciSignOneTimeWriteGrant(`rm -rf ${sq(fixture)}`, cwd, [unusedCheck.target]);
  let wrongCwdErr;
  await assert.rejects(homeBash(wrongCwdGrant), (err) => { wrongCwdErr = err; return true; });
  check(
    "CLI-133: one-time write grant signed for another cwd fails closed before launch",
    wrongCwdErr?.details?.sandboxDenied === true && wrongCwdErr?.details?.sandboxDenialReason === "grant-invalid" && existsSync(fixture),
  );
  // Directory and regular-file inode replacements fail closed before launch.
  const replaceDir = join(caches, "ReplaceDir");
  mkdirSync(replaceDir, { recursive: true });
  const replaceDirCheck = sbx.vinciInspectOneTimeWriteTarget(home, replaceDir);
  assert.equal(replaceDirCheck.status, "ok");
  const replaceDirGrant = sbx.vinciSignOneTimeWriteGrant(`rm -rf ${sq(replaceDir)}`, home, [replaceDirCheck.target]);
  rmdirSync(replaceDir);
  mkdirSync(replaceDir, { recursive: true });
  let replaceDirErr;
  await assert.rejects(homeBash(replaceDirGrant), (err) => { replaceDirErr = err; return true; });
  const replaceFile = join(caches, "replace-file.tmp");
  writeFileSync(replaceFile, "old");
  const replaceFileCheck = sbx.vinciInspectOneTimeWriteTarget(home, replaceFile);
  assert.equal(replaceFileCheck.status, "ok");
  const replaceFileGrant = sbx.vinciSignOneTimeWriteGrant(`rm -f ${sq(replaceFile)}`, home, [replaceFileCheck.target]);
  unlinkSync(replaceFile);
  writeFileSync(replaceFile, "new");
  let replaceFileErr;
  await assert.rejects(homeBash(replaceFileGrant), (err) => { replaceFileErr = err; return true; });
  check(
    "CLI-133: replaced directory and regular-file inodes fail closed before launch",
    replaceDirErr?.details?.sandboxDenied === true &&
      replaceDirErr?.details?.sandboxDenialReason === "grant-invalid" &&
      existsSync(replaceDir) &&
      replaceFileErr?.details?.sandboxDenied === true &&
      replaceFileErr?.details?.sandboxDenialReason === "grant-invalid" &&
      readFileSync(replaceFile, "utf8") === "new",
  );
  const unusedGrant = sbx.vinciSignOneTimeWriteGrant(`rm -rf ${sq(fixture)}`, home, [unusedCheck.target]);
  sbx.vinciResetSandboxPermissions();
  let resetErr;
  await assert.rejects(homeBash(unusedGrant), (err) => { resetErr = err; return true; });
  check(
    "CLI-133: session reset invalidates an unused signed write grant before launch",
    resetErr?.details?.sandboxDenied === true && resetErr?.details?.sandboxDenialReason === "grant-invalid" && existsSync(fixture),
  );
  // Host permission denial inside an approved folder (macOS Seatbelt: sandboxDenied === false).
  if (process.platform === "darwin") {
    const lockedDir = join(caches, "HostLocked");
    mkdirSync(lockedDir, { recursive: true });
    writeFileSync(join(lockedDir, "locked.txt"), "keep");
    chmodSync(lockedDir, 0o555);
    try {
      const lockedCheck = sbx.vinciInspectOneTimeWriteTarget(home, lockedDir);
      assert.equal(lockedCheck.status, "ok");
      const lockedGrant = sbx.vinciSignOneTimeWriteGrant(`rm -f ${sq(join(lockedDir, "locked.txt"))}`, home, [lockedCheck.target]);
      let hostErr;
      await assert.rejects(homeBash(lockedGrant), (err) => { hostErr = err; return true; });
      check(
        "CLI-133: host permission error inside a granted folder reports sandboxDenied=false",
        hostErr?.details?.sandboxDenied === false && existsSync(join(lockedDir, "locked.txt")),
      );
    } finally {
      chmodSync(lockedDir, 0o755);
    }
  }
  // Single-file grant in HOME writes only the granted file and leaves siblings denied.
  const homeSingle = join(home, "single-note.txt");
  const homeSiblingFile = join(home, "sibling-note.txt");
  // Bubblewrap can only bind-mount an existing file; macOS Seatbelt allows creating a new literal target.
  if (process.platform !== "darwin") writeFileSync(homeSingle, "before");
  sbx.vinciGrantWriteFile(home, homeSingle);
  await tools.createWriteToolDefinition(home).execute("cli133-single-write", { path: "single-note.txt", content: "only-one" });
  await assert.rejects(tools.createWriteToolDefinition(home).execute("cli133-sibling-write", { path: "sibling-note.txt", content: "nope" }), /scoped sandbox/);
  check(
    "CLI-133: HOME single-file grant allows only that file and leaves siblings protected",
    readFileSync(homeSingle, "utf8") === "only-one" && !existsSync(homeSiblingFile),
  );
  sbx.vinciResetSandboxPermissions();
}
console.log(`sandbox-integration: ${pass}/${pass} checks passed on ${process.platform}; Linux runtime evidence requires a Linux run.`);
