#!/usr/bin/env bash
# Vinci Code test harness. Run: bash vinci/test/run.sh
#
#   UNIT  — pure logic in the extensions/patches (parsers, tier ladder, undo, guard, memory).
#           Fast, offline, always runs.
#   UI    — drives the real interactive mode through a headless xterm + faux model, checking
#           keyboard flows, dialogs, terminal resizing, and reviewed viewport snapshots.
#   SMOKE — runs the REAL CLI headlessly (pi print mode auto-activates with no TTY): proves every
#           extension + core patch LOADS, auth/gateway works, the agent responds, and tools fire
#           end-to-end. Needs a Vinci login (~/.pi/agent/auth.json) + makes ~2 gateway calls;
#           skipped (not failed) if not logged in or VINCI_SKIP_SMOKE=1.
#
# Every group runs under a per-group wall-clock ceiling (VINCI_TEST_GROUP_TIMEOUT, default 300s). A
# group that wedges or leaks a handle is killed — process group and all — and reported by name with
# its elapsed time. This script always terminates.
#
# What this local command CANNOT judge: subjective aesthetics. The optional EC2 lane adds native
# Linux PTY SVG/cast artifacts; a human still reviews the visual feel before release.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VINCI="${ROOT}/vinci/bin/vinci"
fails=0
# Keep every CLI launch below deterministic: never auto-resume a prior session for this repo (that
# would suppress the fresh welcome the visual test asserts, and load stale history into the crew demo).
export VINCI_NO_RESUME=1
# npm may hoist vitest to the root or nest it per-workspace depending on lockfile state (a clean
# `npm ci --ignore-scripts` currently nests it under packages/*). vitest's exports map does not
# expose dist/cli.js, so probe the known filesystem locations directly.
prepare_workspace() {
VITEST_CLI=""
for candidate in "${ROOT}/node_modules/vitest/dist/cli.js" "${ROOT}/packages/coding-agent/node_modules/vitest/dist/cli.js"; do
  if [ -f "${candidate}" ]; then
    VITEST_CLI="${candidate}"
    break
  fi
done
if [ -z "${VITEST_CLI}" ]; then
  echo "✗ vitest not found (root or packages/coding-agent) — run npm ci --ignore-scripts first" >&2
  exit 1
fi

# HERMETICITY: BUILD the internal workspace packages, never assume a prebuilt artifact.
#
# `npm ci --ignore-scripts` links the workspaces but does NOT build them, and every dist/ is
# gitignored. So a genuinely fresh worktree that follows the declared path -- npm ci, then this
# script -- had `packages/ai/dist` missing and died mid-suite with
#   ERR_MODULE_NOT_FOUND: .../node_modules/@earendil-works/pi-ai/dist/compat.js
# which names a path under node_modules and reads like a broken install rather than a missing
# build. The suite only ever passed because a warm tree happened to carry artifacts an earlier
# build left behind: the tests were being run against a prebuilt leftover, not against anything
# this script guarantees.
#
# We build via vinci/build.sh rather than `npm run build`: the package's own build script runs
# generate-models/generate-image-models, which fetch ~1000 external catalogs over the network.
# build.sh is tsgo-only and offline, so this preflight cannot make an offline harness depend on
# the network.
#
# Checked against the package's DECLARED entry point (its package.json "main"), not a file
# chosen because it happened to be the one that broke -- a check pinned to compat.js would pass
# while a differently-broken build still failed.
WORKSPACE_MAIN="${ROOT}/packages/ai/dist/index.js"
if [ "${VINCI_TEST_REUSE_BUILD:-0}" != "1" ] || [ ! -f "${WORKSPACE_MAIN}" ]; then
  echo "• building current workspace sources (offline) before tests…" >&2
  if ! bash "${ROOT}/vinci/build.sh" >&2; then
    echo "✗ workspace build failed; the suite would otherwise fail as a missing node_modules path" >&2
    exit 1
  fi
fi
if [ ! -f "${WORKSPACE_MAIN}" ]; then
  echo "✗ ${WORKSPACE_MAIN} still absent after the build — refusing to run the suite against" >&2
  echo "  an unbuilt workspace, because the failure surfaces as ERR_MODULE_NOT_FOUND on a" >&2
  echo "  node_modules path and reads like a broken install." >&2
  exit 1
fi
SOURCE_IDENTITY="$(mktemp "${TMPDIR:-/tmp}/vinci-test-source.XXXXXX")" || exit 1
trap 'rm -f "${SOURCE_IDENTITY}"' EXIT
if ! cp "${ROOT}/vinci/dist/source-identity.json" "${SOURCE_IDENTITY}" || ! node "${ROOT}/vinci/scripts/build-source-identity.mjs" check "${ROOT}" "${SOURCE_IDENTITY}"; then
  echo "run.sh: runtime/build source identity is invalid before tests; rebuild the selected inputs and retry." >&2
  exit 1
fi
}

GROUP_INDEX=0
SHARD_INDEX=1
SHARD_COUNT=1
if [ -n "${VINCI_TEST_SHARD:-}" ]; then
  if [[ ! "${VINCI_TEST_SHARD}" =~ ^([1-9][0-9]{0,5})/([1-9][0-9]{0,5})$ ]]; then
    echo "run.sh: invalid shard \"${VINCI_TEST_SHARD}\"; use VINCI_TEST_SHARD=i/n with 1 <= i <= n." >&2
    exit 1
  fi
  SHARD_INDEX="${BASH_REMATCH[1]}"
  SHARD_COUNT="${BASH_REMATCH[2]}"
  if [ "${SHARD_INDEX}" -gt "${SHARD_COUNT}" ]; then
    echo "run.sh: invalid shard \"${VINCI_TEST_SHARD}\"; choose i <= n." >&2
    exit 1
  fi
fi

select_group() {
  local label="$1"
  # Calls arrive here only after the node-version and fixture conditions below.
  GROUP_INDEX=$((GROUP_INDEX + 1))
  if [ "${VINCI_TEST_LIST_GROUPS:-0}" = "1" ]; then
    printf '%s\n' "${label}" >&3
    return 1
  fi
  if [ $(((GROUP_INDEX - 1) % SHARD_COUNT)) -ne $((SHARD_INDEX - 1)) ]; then
    echo "SKIP-SHARD ${label}"
    return 1
  fi
}

record_group_pass() {
  if [ -n "${VINCI_TEST_GROUPS_FILE:-}" ]; then
    if ! printf '%s\n' "$1" >>"${VINCI_TEST_GROUPS_FILE}"; then
      echo "run.sh: cannot record group \"$1\" in \"${VINCI_TEST_GROUPS_FILE}\"; repair the artifact path and retry." >&2
      fails=$((fails + 1))
      return 1
    fi
  fi
}

terminate_process_group() {
  local process_group_id="$1"
  kill -TERM -- "-${process_group_id}" 2>/dev/null || true
  sleep 2
  kill -KILL -- "-${process_group_id}" 2>/dev/null || true
  # BOUNDED reap: SIGKILL kills any normal process, but a zombie/uninterruptible (D-state) one could
  # keep the group observable forever. Cap the wait at ~5s so an unkillable remnant can't hang the
  # harness — the exact failure this supervisor exists to prevent.
  local reap_attempts=0
  while kill -0 -- "-${process_group_id}" 2>/dev/null; do
    if [ "${reap_attempts}" -ge 50 ]; then
      break
    fi
    kill -KILL -- "-${process_group_id}" 2>/dev/null || true
    sleep 0.1
    reap_attempts=$((reap_attempts + 1))
  done
}

# Single-process watchdog timer (avoids bash 3.2 wait+trap signal races and orphaned sleep processes
# on macOS, while keeping stdin/stdout/stderr detached so piped callers never hang).
start_watchdog_timer() {
  local timeout_seconds="$1"
  local timeout_marker="$2"
  local pgid="$3"
  perl -MTime::HiRes=time -e '
    use strict;
    use warnings;
    my ($secs, $marker, $pgid) = @ARGV;
    exit 0 unless defined $secs && $secs =~ /^\d+(?:\.\d+)?$/;
    my $end = time + $secs;
    while ((my $rem = $end - time) > 0) {
      select(undef, undef, undef, $rem);
    }
    if (open(my $fh, ">", $marker)) {
      close($fh);
    }
    kill("TERM", -$pgid);
    for (1..20) {
      last unless kill(0, -$pgid);
      select(undef, undef, undef, 0.1);
    }
    for (1..50) {
      last unless kill(0, -$pgid);
      kill("KILL", -$pgid);
      select(undef, undef, undef, 0.1);
    }
  ' "${timeout_seconds}" "${timeout_marker}" "${pgid}" </dev/null >/dev/null 2>&1 &
  timer_pid=$!
}

# Bounded run of ONE test group as its own process group, stdio inherited so its output still streams
# live. Returns the group's exit status, or 124 if the ceiling was hit. Same supervision shape as
# run_cli_supervised below, minus the output file: a group writes to the harness's own stdout (an
# inherited fd, not a capture pipe), so a leaked descendant cannot wedge a `$(...)` read here.
supervise_group() (
  local timeout_seconds="$1"
  shift
  local timeout_marker
  timeout_marker="$(mktemp)"
  rm -f "${timeout_marker}"
  local command_pid=""
  local timer_pid=""

  cleanup_supervised_group() {
    if [ -n "${timer_pid}" ]; then
      kill "${timer_pid}" 2>/dev/null || true
      wait "${timer_pid}" 2>/dev/null || true
    fi
    if [ -n "${command_pid}" ]; then
      if kill -0 -- "-${command_pid}" 2>/dev/null; then
        terminate_process_group "${command_pid}"
      fi
      wait "${command_pid}" 2>/dev/null || true
    fi
    rm -f "${timeout_marker}"
  }
  trap cleanup_supervised_group EXIT HUP INT TERM

  perl -MPOSIX=setsid -e 'setsid() or die "setsid failed: $!"; exec @ARGV' "$@" &
  command_pid=$!
  start_watchdog_timer "${timeout_seconds}" "${timeout_marker}" "${command_pid}"

  local status
  if wait "${command_pid}"; then
    status=0
  else
    status=$?
  fi
  if [ -f "${timeout_marker}" ]; then
    wait "${timer_pid}" 2>/dev/null || true
    status=124
  else
    kill "${timer_pid}" 2>/dev/null || true
    wait "${timer_pid}" 2>/dev/null || true
    # A group that RETURNED but left descendants behind (a leaked `vinci --mode rpc` child) would
    # otherwise outlive the harness. Reap the whole group either way.
    if kill -0 -- "-${command_pid}" 2>/dev/null; then
      terminate_process_group "${command_pid}"
    fi
  fi
  timer_pid=""
  command_pid=""
  rm -f "${timeout_marker}"
  trap - EXIT HUP INT TERM
  return "${status}"
)

# Every group below runs through this. A group that leaks a handle and never exits (crew-integration
# printed "138/138 checks passed" and then sat at 0% CPU forever on an unreleased RPC timer) now costs
# one named, timed red line instead of a harness that never returns — the failure mode that trains
# people to ignore a red result. Raise VINCI_TEST_GROUP_TIMEOUT for a genuinely slow machine.
GROUP_TIMEOUT_SECONDS="${VINCI_TEST_GROUP_TIMEOUT:-300}"

check_source_identity() {
  local label="$1"
  if [ "${VINCI_TEST_LIST_GROUPS:-0}" = "1" ]; then
    return 0
  fi
  if [ -z "${SOURCE_IDENTITY:-}" ] || [ ! -f "${SOURCE_IDENTITY}" ]; then
    echo "run.sh: SOURCE_IDENTITY is unset or missing after \"${label}\"; prepare_workspace must initialize it before running tests." >&2
    exit 1
  fi
  if ! node "${ROOT}/vinci/scripts/build-source-identity.mjs" check "${ROOT}" "${SOURCE_IDENTITY}"; then
    echo "run.sh: group \"${label}\" changed runtime/build source bytes; isolate its writes from the source tree and rebuild before retrying." >&2
    exit 1
  fi
}

run_group() {
  local label="$1"
  shift
  select_group "${label}" || return 0
  local started="${SECONDS}"
  supervise_group "${GROUP_TIMEOUT_SECONDS}" "$@"
  local status=$?
  check_source_identity "${label}"
  local elapsed=$((SECONDS - started))
  if [ "${status}" -eq 124 ]; then
    echo "  ✗ ${label}: TIMED OUT after ${elapsed}s (ceiling ${GROUP_TIMEOUT_SECONDS}s) — process group killed"
    fails=$((fails + 1))
  elif [ "${status}" -ne 0 ]; then
    # Name the group. Without this the harness prints only "N test group(s) failed" at the very
    # end, with nothing anywhere in the log saying WHICH -- a CI run then reports a failure that
    # cannot be located from its own output. (Cost several hours of bisecting to find that the
    # silence was the harness, not the test.)
    echo "  ✗ ${label}: FAILED (exit ${status}) after ${elapsed}s"
    fails=$((fails + 1))
  else
    echo "  ✓ ${label}: passed after ${elapsed}s"
    record_group_pass "${label}" || return 1
  fi
  return "${status}"
}

run_cli_supervised() (
  local timeout_seconds="$1"
  shift
  local output_file
  output_file="$(mktemp)"
  local timeout_marker="${output_file}.timeout"
  local command_pid=""
  local timer_pid=""

  cleanup_supervised_cli() {
    if [ -n "${timer_pid}" ]; then
      kill "${timer_pid}" 2>/dev/null || true
      wait "${timer_pid}" 2>/dev/null || true
    fi
    if [ -n "${command_pid}" ]; then
      if kill -0 -- "-${command_pid}" 2>/dev/null; then
        terminate_process_group "${command_pid}"
      fi
      wait "${command_pid}" 2>/dev/null || true
    fi
    rm -f "${output_file}" "${timeout_marker}"
  }
  trap cleanup_supervised_cli EXIT HUP INT TERM

  # Start the launcher as a process-group leader. If either the launcher or Node wedges, the timer
  # terminates the whole group so no descendant can retain an output pipe and hang this harness.
  perl -MPOSIX=setsid -e 'setsid() or die "setsid failed: $!"; exec @ARGV' "$@" >"${output_file}" 2>&1 &
  command_pid=$!
  start_watchdog_timer "${timeout_seconds}" "${timeout_marker}" "${command_pid}"

  # The timer terminates the whole group on timeout, so this wait returns for any KILLABLE wedge (the
  # real #12 failure mode — an idle-in-run-loop hang). A SIGKILL-immune process (kernel D-state: stuck
  # NFS/driver I/O) cannot be preempted by any userspace timeout and would block this wait — an OS
  # pathology, accepted as out of scope; the bounded reap above at least stops the KILL-spam loop.
  local status
  if wait "${command_pid}"; then
    status=0
  else
    status=$?
  fi
  if [ -f "${timeout_marker}" ]; then
    wait "${timer_pid}" 2>/dev/null || true
    status=124
  else
    kill "${timer_pid}" 2>/dev/null || true
    wait "${timer_pid}" 2>/dev/null || true
    if kill -0 -- "-${command_pid}" 2>/dev/null; then
      terminate_process_group "${command_pid}"
    fi
  fi
  timer_pid=""
  command_pid=""
  cat "${output_file}"
  rm -f "${output_file}" "${timeout_marker}"
  trap - EXIT HUP INT TERM
  return "${status}"
)

run_test_groups() {
echo "── UNIT ──────────────────────────────────────────────"
run_group canonical-sweep node "${ROOT}/vinci/test/canonical-sweep.mjs"
run_group contracts-runtime-guard node "${ROOT}/vinci/test/contracts-runtime-guard.mjs"
run_group runtime-dependency-staging node "${ROOT}/vinci/test/runtime-dependency-staging.mjs"
run_group build-source-identity node "${ROOT}/vinci/test/build-source-identity.mjs"
run_group identity-contract node "${ROOT}/vinci/test/identity-contract.mjs"
run_group runtime-cli node "${ROOT}/vinci/test/runtime-integration.mjs"
if [ -n "${VINCI_RUNTIME_WORK_ROOT:-}" ] && [ -n "${VINCI_RUN_MODULE:-}" ] && [ -n "${VINCI_APPROVAL_MODULE:-}" ] && [ -n "${VINCI_RECEIPT_MODULE:-}" ] && [ -n "${VINCI_PI_FIXTURE:-}" ]; then
  run_group runtime-work node "${ROOT}/vinci/test/runtime-work-integration.mjs"
else
  echo "  SKIP runtime-work: operator-selected Work root and all exact canonical fixture modules are required; actual Work service qualification remains unqualified."
fi
if [ -n "${VINCI_RUNTIME_CONFIG:-}" ] && [ -n "${VINCI_RUNTIME_SHARED_RUN:-}" ] && [ "${VINCI_RUNTIME_SHARED_FIXTURE:-}" = "local-synthetic-task" ]; then
  run_group runtime-shared-task node "${ROOT}/vinci/test/runtime-shared-task-conformance.mjs"
else
  echo "  SKIP runtime-shared-task: an operator-selected private config and existing synthetic run are required; shared-store qualification remains unqualified."
fi
run_group deepinfra-provider-integration node "${ROOT}/vinci/test/deepinfra-provider-integration.mjs"
run_group vllm-provider-integration node "${ROOT}/vinci/test/vllm-provider-integration.mjs"
# BYOK: the launcher's provider-flag matrix, and proof that a BYOK session keeps every VINCI_CODE
# guard. Both existed and passed for a while WITHOUT being listed here, so the aggregate gate was
# green while neither ever ran — an inert guard. Wired in so a failure actually fails the release.
run_group launcher-diagnostics node --test "${ROOT}/vinci/test/launcher-diagnostics.test.mjs"
run_group byok-launcher-integration node "${ROOT}/vinci/test/byok-launcher-integration.mjs"
run_group vinci-launcher-refusals node "${ROOT}/vinci/test/vinci-launcher-refusals.mjs"
run_group byok-guards-integration env VINCI_CODE=1 node "${ROOT}/vinci/test/byok-guards-integration.mjs"
# Public docs must not teach an obsolete opt-in, link a repo readers cannot open, or pin a version.
# Each of those actually shipped during the open-sourcing work and was caught by eye, not by a gate.
run_group docs-accuracy-integration node "${ROOT}/vinci/test/docs-accuracy-integration.mjs"
# Pre-commit secret scanner: its pattern set is DERIVED from vinci-mask-secrets.ts TOKEN_PATTERNS,
# so its coverage is pinned here per shape — the scanner itself only ever sees staged content, and
# a pattern that never ran anywhere was exactly the inert-guard failure run.sh exists to prevent.
run_group check-secrets-patterns node --test "${ROOT}/scripts/check-secrets.test.mjs"
run_group release-bookkeeping node --test "${ROOT}/scripts/check-commit-message.test.mjs" "${ROOT}/vinci/scripts/prepare-release.test.mjs"
run_group install-guard-integration node "${ROOT}/vinci/test/install-guard-integration.mjs"
run_group node-runtime-probe node --test "${ROOT}/vinci/test/node-runtime-probe.test.mjs"
run_group priority-integration node "${ROOT}/vinci/test/priority-integration.mjs"
run_group cli-120-timeout-retry-integration node "${ROOT}/vinci/test/cli-120-timeout-retry-integration.mjs"
run_group update-integration node "${ROOT}/vinci/test/update-integration.mjs"
run_group release-manifest-cas node "${ROOT}/vinci/test/release-manifest-cas.mjs"
run_group release-candidate-gates node --test "${ROOT}/vinci/test/release-candidate-gates.mjs"
run_group release-candidate-cli node --test "${ROOT}/vinci/test/release-candidate-cli.mjs"
run_group release-candidate-download node --test "${ROOT}/vinci/test/release-candidate-download.mjs"
run_group release-candidate-extract python3 -I "${ROOT}/vinci/test/release-candidate-extract.py"
# VINCI_ENV=dev: launcher resolution (dev URLs, isolated agent dir, updates off, explicit-env-wins,
# unknown-value rejection), updater dev gate + doctor report, shared vinci-links origin, header badge.
run_group dev-env-integration node "${ROOT}/vinci/test/dev-env-integration.mjs"
run_group tool-bootstrap-integration node "${ROOT}/vinci/test/tool-bootstrap-integration.mjs"
run_group offline-download-policy node "${ROOT}/vinci/test/offline-download-policy.mjs"
run_group advisor-integration node "${ROOT}/vinci/test/advisor-integration.mjs"
run_group fortissimo-escalation-integration node --test --test-concurrency=1 "${ROOT}/vinci/test/fortissimo-escalation-integration.mjs"
run_group header-hint-integration node "${ROOT}/vinci/test/header-hint-integration.mjs"
# The agent-directory override is DERIVED from piConfig, so a hardcoded upstream "PI_…" spelling reads
# a dead variable: the header then reports "not signed in" and creates ~/.pi/agent on a machine that
# does not use it. Pins every reader/writer of that directory to the configured one.
run_group agent-dir-env-integration node "${ROOT}/vinci/test/agent-dir-env-integration.mjs"
run_group character-shell-hint-integration node "${ROOT}/vinci/test/character-shell-hint-integration.mjs"
run_group vinci-copy-integration node "${ROOT}/vinci/test/vinci-copy-integration.mjs"
run_group ask-checklist-integration node "${ROOT}/vinci/test/ask-checklist-integration.mjs"
run_group issue-integration node "${ROOT}/vinci/test/issue-integration.mjs"
run_group billing-codes-integration node "${ROOT}/vinci/test/billing-codes-integration.mjs"
run_group refusal-and-wait-integration node "${ROOT}/vinci/test/refusal-and-wait-integration.mjs"
run_group 402-classification-integration node "${ROOT}/vinci/test/402-classification-integration.mjs"
run_group model-error-status-boundaries node --test "${ROOT}/vinci/test/model-error-status-boundaries.test.mjs"
run_group 402-escalation-no-downgrade node "${ROOT}/vinci/test/402-escalation-no-downgrade.mjs"
run_group no-downgrade-integration node "${ROOT}/vinci/test/no-downgrade-integration.mjs"
run_group canonical-verdicts-contract node "${ROOT}/vinci/test/canonical-verdicts-contract.mjs"
run_group private-contracts-drift node "${ROOT}/vinci/test/private-contracts-drift.mjs"
run_group contract-vocabulary node "${ROOT}/vinci/test/contract-vocabulary.mjs"
run_group units node "${ROOT}/vinci/test/units.mjs"
# Worker daemon: every vinci/test/worker-*.mjs runs, discovered by glob so a new file cannot be
# silently omitted (a hand-maintained list here once registered 3 of 13 while the other 10 were
# red on the production bus contract). Zero matches is a failure, not a pass.
worker_test_count=0
for worker_test in "${ROOT}"/vinci/test/worker-*.mjs; do
  [ -e "${worker_test}" ] || continue
  worker_test_count=$((worker_test_count + 1))
  run_group "$(basename "${worker_test}" .mjs)" node "${worker_test}"
done
if [ "${worker_test_count}" -eq 0 ]; then
  echo "run.sh: no worker tests found under vinci/test/worker-*.mjs" >&2
  exit 1
fi
# Containment broker: the whole vinci/containment-broker/test suite. These tests, the two trampoline
# mutant gates and the native Linux build gate existed through a full development cycle without being
# listed here, and the package is not an npm workspace either — so no CI job could see them and none
# ever ran. Same inert-guard shape as the BYOK tests above. Discovered by glob so a new test file
# cannot be silently omitted; zero matches is a failure, not a pass.
containment_broker_test_count=0
for containment_broker_test in "${ROOT}"/vinci/containment-broker/test/*.test.mjs; do
  [ -e "${containment_broker_test}" ] || continue
  containment_broker_test_count=$((containment_broker_test_count + 1))
done
if [ "${containment_broker_test_count}" -eq 0 ]; then
  echo "run.sh: no containment-broker tests found under vinci/containment-broker/test/*.test.mjs" >&2
  exit 1
fi
run_group containment-broker node --test "${ROOT}"/vinci/containment-broker/test/*.test.mjs
# Print-mode liveness: every prompt gets a fresh idle watchdog, all session activity resets it,
# tool execution suspends it, invalid timeout configuration falls back safely, and cleanup cancels it.
run_group print-mode-liveness node --experimental-strip-types --input-type=module --eval '
  import {
    armPrintModeLivenessWatchdog,
    armStartupLivenessWatchdog,
    printModePrestreamTimeoutMs,
    runPrintMode,
    setPrintModeTerminatingForTest,
  } from "./packages/coding-agent/src/modes/print-mode.ts";

  const createClock = () => {
    let now = 0;
    let nextHandle = 1;
    const pending = new Map();
    return {
      clock: {
        setTimeout: (callback, timeoutMs) => {
          const handle = nextHandle++;
          pending.set(handle, { callback, deadline: now + timeoutMs });
          return handle;
        },
        clearTimeout: (handle) => {
          pending.delete(handle);
        },
      },
      advance: (elapsedMs) => {
        now += elapsedMs;
        const due = [...pending.entries()]
          .filter(([, timer]) => timer.deadline <= now)
          .sort((left, right) => left[1].deadline - right[1].deadline);
        for (const [handle, timer] of due) {
          if (!pending.delete(handle)) continue;
          timer.callback();
        }
      },
      pendingCount: () => pending.size,
    };
  };

  setPrintModeTerminatingForTest(false);
  const previousTimeout = process.env.VINCI_PRESTREAM_TIMEOUT_MS;
  const nativeProcessExit = process.exit;
  try {
    process.env.VINCI_PRESTREAM_TIMEOUT_MS = "100";
    const startupTimeoutClock = createClock();
    let startupTimeoutFires = 0;
    process.exit = (code) => {
      if (code !== 1) throw new Error(`startup watchdog exited with ${code} instead of 1`);
      startupTimeoutFires++;
    };
    armStartupLivenessWatchdog(startupTimeoutClock.clock);
    startupTimeoutClock.advance(101);
    startupTimeoutClock.advance(100);
    if (startupTimeoutFires !== 1 || startupTimeoutClock.pendingCount() !== 0) {
      throw new Error(`startup watchdog deadline fired ${startupTimeoutFires} times instead of once`);
    }

    const startupTerminatingClock = createClock();
    let startupTerminatingFires = 0;
    process.exit = () => {
      startupTerminatingFires++;
    };
    const startupTerminatingWatchdog = armStartupLivenessWatchdog(startupTerminatingClock.clock);
    setPrintModeTerminatingForTest(true);
    startupTerminatingClock.advance(101);
    startupTerminatingWatchdog.cancel();
    startupTerminatingWatchdog.cancel();
    setPrintModeTerminatingForTest(false);
    if (startupTerminatingFires !== 0 || startupTerminatingClock.pendingCount() !== 0) {
      throw new Error("terminating startup watchdog invoked its timeout action or left a timer pending");
    }
  } finally {
    process.exit = nativeProcessExit;
    setPrintModeTerminatingForTest(false);
    if (previousTimeout === undefined) {
      delete process.env.VINCI_PRESTREAM_TIMEOUT_MS;
    } else {
      process.env.VINCI_PRESTREAM_TIMEOUT_MS = previousTimeout;
    }
  }

  const timeoutClock = createClock();
  let timeoutFires = 0;
  armPrintModeLivenessWatchdog(() => timeoutFires++, 100, timeoutClock.clock);
  timeoutClock.advance(101);
  timeoutClock.advance(100);
  if (timeoutFires !== 1) {
    throw new Error(`watchdog deadline fired ${timeoutFires} times instead of once`);
  }

  const activityClock = createClock();
  let activityFires = 0;
  const activityWatchdog = armPrintModeLivenessWatchdog(
    () => activityFires++,
    100,
    activityClock.clock,
  );
  activityClock.advance(90);
  activityWatchdog.activity();
  activityClock.advance(99);
  if (activityFires !== 0) {
    throw new Error("session activity did not reset the watchdog deadline");
  }
  activityClock.advance(1);
  if (activityFires !== 1) {
    throw new Error("reset watchdog did not fire after a full idle timeout");
  }

  const toolClock = createClock();
  let toolFires = 0;
  const toolWatchdog = armPrintModeLivenessWatchdog(() => toolFires++, 100, toolClock.clock);
  toolClock.advance(90);
  toolWatchdog.toolExecutionStart("compat");
  toolClock.advance(1_000);
  if (toolFires !== 0 || toolClock.pendingCount() !== 0) {
    throw new Error("tool execution did not suspend the watchdog");
  }
  toolWatchdog.toolExecutionEnd("compat");
  toolClock.advance(99);
  if (toolFires !== 0) {
    throw new Error("watchdog fired before a full timeout after tool completion");
  }
  toolClock.advance(1);
  if (toolFires !== 1) {
    throw new Error("watchdog did not resume after tool completion");
  }

  const boundaryClock = createClock();
  let boundaryFires = 0;
  const boundaryWatchdog = armPrintModeLivenessWatchdog(
    () => boundaryFires++,
    100,
    boundaryClock.clock,
  );
  boundaryWatchdog.toolExecutionStart("boundary");
  boundaryClock.advance(1_000);
  if (boundaryFires !== 0) {
    throw new Error("unmatched tool start did not suspend the watchdog");
  }
  boundaryWatchdog.turnBoundary();
  boundaryClock.advance(99);
  if (boundaryFires !== 0) {
    throw new Error("turn boundary fired before a full idle timeout");
  }
  boundaryClock.advance(1);
  if (boundaryFires !== 1) {
    throw new Error("turn boundary did not resume a watchdog suspended by an unmatched tool start");
  }

  const hookHangClock = createClock();
  let hookHangFires = 0;
  const hookHangWatchdog = armPrintModeLivenessWatchdog(
    () => hookHangFires++,
    100,
    hookHangClock.clock,
  );
  hookHangWatchdog.toolExecutionStart("t1");
  hookHangClock.advance(1_000);
  if (hookHangFires !== 0 || hookHangClock.pendingCount() !== 0) {
    throw new Error("tool execution did not suspend before hooks started");
  }
  hookHangWatchdog.toolHooksStart("t1");
  if (hookHangClock.pendingCount() !== 1) {
    throw new Error("tool_hooks_start did not arm the watchdog");
  }
  hookHangClock.advance(101);
  if (hookHangFires !== 1) {
    throw new Error("hung afterToolCall hook did not fire the watchdog");
  }

  const overlappingClock = createClock();
  let overlappingFires = 0;
  const overlappingWatchdog = armPrintModeLivenessWatchdog(
    () => overlappingFires++,
    100,
    overlappingClock.clock,
  );
  overlappingWatchdog.toolExecutionStart("A");
  overlappingWatchdog.toolExecutionStart("B");
  overlappingWatchdog.toolHooksStart("A");
  overlappingWatchdog.toolExecutionEnd("A");
  overlappingClock.advance(1_000);
  if (overlappingFires !== 0 || overlappingClock.pendingCount() !== 0) {
    throw new Error("tool A hook/end pairing ignored tool B still executing");
  }
  overlappingWatchdog.toolHooksStart("B");
  if (overlappingClock.pendingCount() !== 1) {
    throw new Error("tool B hook boundary did not arm after all executions settled");
  }
  overlappingWatchdog.toolExecutionEnd("B");
  if (overlappingClock.pendingCount() !== 1) {
    throw new Error("tool B end double-decremented or duplicated the watchdog timer");
  }
  overlappingClock.advance(99);
  if (overlappingFires !== 0) {
    throw new Error("overlapping tool completion did not restart a full timeout");
  }
  overlappingClock.advance(1);
  if (overlappingFires !== 1) {
    throw new Error("overlapping tool completion did not resume the watchdog");
  }

  const duplicateEndClock = createClock();
  let duplicateEndFires = 0;
  const duplicateEndWatchdog = armPrintModeLivenessWatchdog(
    () => duplicateEndFires++,
    100,
    duplicateEndClock.clock,
  );
  duplicateEndWatchdog.toolExecutionStart("X");
  duplicateEndWatchdog.toolExecutionStart("Y");
  duplicateEndWatchdog.toolHooksStart("X");
  duplicateEndWatchdog.toolExecutionEnd("X");
  duplicateEndWatchdog.toolExecutionEnd("X");
  duplicateEndClock.advance(1_000);
  if (duplicateEndFires !== 0 || duplicateEndClock.pendingCount() !== 0) {
    throw new Error("a duplicate tool end broke the suspension of a still-executing sibling");
  }
  duplicateEndWatchdog.toolExecutionEnd("Y");
  duplicateEndClock.advance(101);
  if (duplicateEndFires !== 1) {
    throw new Error("watchdog did not resume after the sibling of a duplicated end completed");
  }

  const unmatchedEndClock = createClock();
  let unmatchedEndFires = 0;
  const unmatchedEndWatchdog = armPrintModeLivenessWatchdog(
    () => unmatchedEndFires++,
    100,
    unmatchedEndClock.clock,
  );
  unmatchedEndWatchdog.toolExecutionEnd("unknown");
  unmatchedEndClock.advance(101);
  if (unmatchedEndFires !== 1) {
    throw new Error("unmatched tool execution end broke the armed watchdog");
  }

  const cancelledClock = createClock();
  let cancelledFires = 0;
  const cancelledWatchdog = armPrintModeLivenessWatchdog(
    () => cancelledFires++,
    100,
    cancelledClock.clock,
  );
  cancelledWatchdog.cancel();
  cancelledWatchdog.activity();
  cancelledClock.advance(101);
  if (cancelledFires !== 0 || cancelledClock.pendingCount() !== 0) {
    throw new Error("late activity re-armed a cancelled watchdog");
  }

  const terminatingClock = createClock();
  let terminatingFires = 0;
  const terminatingWatchdog = armPrintModeLivenessWatchdog(
    () => terminatingFires++,
    100,
    terminatingClock.clock,
  );
  setPrintModeTerminatingForTest(true);
  terminatingClock.advance(101);
  terminatingWatchdog.cancel();
  setPrintModeTerminatingForTest(false);
  if (terminatingFires !== 0) {
    throw new Error("terminating watchdog invoked its timeout callback");
  }

  const sequentialClock = createClock();
  let sequentialFires = 0;
  for (let prompt = 0; prompt < 2; prompt++) {
    const watchdog = armPrintModeLivenessWatchdog(
      () => sequentialFires++,
      100,
      sequentialClock.clock,
    );
    watchdog.activity();
    watchdog.cancel();
    sequentialClock.advance(101);
  }
  if (sequentialFires !== 0 || sequentialClock.pendingCount() !== 0) {
    throw new Error("sequential prompts did not create and cancel fresh watchdogs");
  }

  try {
    for (const invalid of ["NaN", "Infinity", "0", "-1", "1.5", "300001", "999999999999999999999"]) {
      process.env.VINCI_PRESTREAM_TIMEOUT_MS = invalid;
      if (printModePrestreamTimeoutMs() !== 180_000) {
        throw new Error(`invalid timeout ${invalid} did not fall back to 180000ms`);
      }
    }
    process.env.VINCI_PRESTREAM_TIMEOUT_MS = "300000";
    if (printModePrestreamTimeoutMs() !== 300_000) {
      throw new Error("valid maximum timeout was rejected");
    }
  } finally {
    if (previousTimeout === undefined) {
      delete process.env.VINCI_PRESTREAM_TIMEOUT_MS;
    } else {
      process.env.VINCI_PRESTREAM_TIMEOUT_MS = previousTimeout;
    }
  }

  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  const promptClock = createClock();
  let startupHandoffFires = 0;
  try {
    process.env.VINCI_PRESTREAM_TIMEOUT_MS = "180000";
    process.exit = () => {
      startupHandoffFires++;
    };
    globalThis.setTimeout = (callback, timeoutMs) => {
      if (timeoutMs !== 180_000) throw new Error(`unexpected prompt timeout ${timeoutMs}`);
      return promptClock.clock.setTimeout(callback, timeoutMs);
    };
    globalThis.clearTimeout = (handle) => {
      promptClock.clock.clearTimeout(handle);
    };

    let subscriber = () => {};
    let promptCount = 0;
    const session = {
      agent: { waitForIdle: async () => {} },
      bindExtensions: async () => {},
      navigateTree: async () => ({ cancelled: false }),
      prompt: async () => {
        promptCount++;
        if (promptCount === 1 && promptClock.pendingCount() !== 1) {
          throw new Error("first per-prompt watchdog did not cancel and replace the startup watchdog");
        }
        subscriber({ type: "message_start", message: { role: "assistant" } });
        // Generic-event activity through the real subscription: let the timer approach its
        // deadline, reset it with a non-message session event, then cross the ORIGINAL deadline —
        // a broken activity() wiring fires the watchdog here (process exit), a working one has a
        // live timer pending against the new deadline.
        promptClock.advance(179_999);
        subscriber({ type: "queue_update", steering: [], followUp: [] });
        promptClock.advance(2);
        if (promptClock.pendingCount() !== 1) {
          throw new Error("a generic session event did not reset the watchdog via session.subscribe");
        }
        subscriber({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} });
        if (promptClock.pendingCount() !== 0) {
          throw new Error("tool_execution_start did not suspend the watchdog via session.subscribe");
        }
        subscriber({ type: "tool_hooks_start", toolCallId: "t1", toolName: "read" });
        if (promptClock.pendingCount() !== 1) {
          throw new Error("tool_hooks_start did not re-arm via session.subscribe before tool end");
        }
        subscriber({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: {}, isError: false });
        if (promptClock.pendingCount() !== 1) {
          throw new Error("tool_execution_end did not resume the watchdog via session.subscribe");
        }
        // Turn-boundary recovery through the real subscription: each boundary event must rescue
        // a watchdog suspended by a tool start whose end never arrived.
        subscriber({ type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: {} });
        subscriber({ type: "turn_end", turnIndex: 0, message: { role: "assistant" }, toolResults: [] });
        if (promptClock.pendingCount() !== 1) {
          throw new Error("turn_end did not resume a suspended watchdog via session.subscribe");
        }
        subscriber({ type: "tool_execution_start", toolCallId: "t3", toolName: "read", args: {} });
        subscriber({ type: "agent_end", messages: [] });
        if (promptClock.pendingCount() !== 1) {
          throw new Error("agent_end did not resume a suspended watchdog via session.subscribe");
        }
      },
      reload: async () => {},
      sessionManager: { getHeader: () => undefined },
      state: { messages: [] },
      subscribe: (next) => {
        subscriber = next;
        return () => {};
      },
    };
    const runtimeHost = {
      dispose: async () => {},
      session,
      setRebindSession: () => {},
    };
    armStartupLivenessWatchdog(promptClock.clock);
    const exitCode = await runPrintMode(runtimeHost, {
      mode: "text",
      initialMessage: "first",
      messages: ["/noop"],
    });
    promptClock.advance(180_001);
    if (exitCode !== 0 || startupHandoffFires !== 0 || promptClock.pendingCount() !== 0) {
      throw new Error("runPrintMode did not hand off startup to fresh per-prompt watchdogs cleanly");
    }

    armStartupLivenessWatchdog(promptClock.clock);
    const noPromptExitCode = await runPrintMode(runtimeHost, { mode: "text" });
    promptClock.advance(180_001);
    if (noPromptExitCode !== 2 || startupHandoffFires !== 0 || promptClock.pendingCount() !== 0) {
      throw new Error("runPrintMode no-prompt teardown did not cancel the startup watchdog");
    }
  } finally {
    process.exit = nativeProcessExit;
    globalThis.setTimeout = nativeSetTimeout;
    globalThis.clearTimeout = nativeClearTimeout;
    setPrintModeTerminatingForTest(false);
    if (previousTimeout === undefined) {
      delete process.env.VINCI_PRESTREAM_TIMEOUT_MS;
    } else {
      process.env.VINCI_PRESTREAM_TIMEOUT_MS = previousTimeout;
    }
  }
  console.log("  ✓ print-mode liveness watchdog lifecycle + timeout validation");
'
# Production loads every extension through an isolated jiti instance; prove their shared shell state
# remains one store instead of leaving the composer stuck on "checking".
run_group ui-state-integration node "${ROOT}/vinci/test/ui-state-integration.mjs"
run_group vero-integration node "${ROOT}/vinci/test/vero-integration.mjs"
run_group pairing-progress node "${ROOT}/vinci/test/pairing-progress.mjs"
run_group pairing-recovery node "${ROOT}/vinci/test/pairing-recovery.mjs"
run_group vero-presentation-sources node --test --test-reporter=tap "${ROOT}/vinci/test/vero-presentation-sources.test.mjs"
run_group look-render node "${ROOT}/vinci/test/look-render.mjs"
run_group launcher-presentation node "${ROOT}/vinci/test/launcher-presentation.mjs"
run_group shell-recovery-integration node "${ROOT}/vinci/test/shell-recovery-integration.mjs"
run_group non-tty-output-integration node "${ROOT}/vinci/test/non-tty-output-integration.mjs"
run_group headless-required-operations node "${ROOT}/vinci/test/headless-required-operations.mjs"
# User messages submitted mid-run remain visibly queued until the agent receives them.
run_group queue-integration node "${ROOT}/vinci/test/queue-integration.mjs"
# Requested/resolved model identity and route pins survive session resume; route drift is visible.
run_group model-provenance-integration node "${ROOT}/vinci/test/model-provenance-integration.mjs"
run_group model-drift-stop node "${ROOT}/vinci/test/model-drift-stop.mjs"
run_group fortissimo-alias-integration node --test --test-concurrency=1 "${ROOT}/vinci/test/fortissimo-alias-integration.mjs"
run_group fortissimo-launcher-host node --test --test-concurrency=1 "${ROOT}/vinci/test/fortissimo-launcher-host.mjs"
# Dirty-tree grounding: current changes are injected as bounded data before coding work starts.
run_group workspace-integration node "${ROOT}/vinci/test/workspace-integration.mjs"
# Failed/stale verification is sticky across edits and cannot be narrated away as success.
run_group verification-state-integration node "${ROOT}/vinci/test/verification-state-integration.mjs"
# Honest sandbox blockers preserve the model's report and do not enqueue futile recovery turns.
run_group verification-blocked-report-integration node "${ROOT}/vinci/test/verification-blocked-report-integration.mjs"
# The latch LIFECYCLE: every shape is driven fail -> exact rerun -> clear. Two rounds of #56/#66
# shipped a latch that formed correctly and could never resolve, because every test asserted the
# latch FORMS and none asserted it RESOLVES (VERIFICATION_LATCH_DESIGN.md, guarantee 8).
run_group verification-latch-lifecycle node "${ROOT}/vinci/test/verification-latch-lifecycle.mjs"
run_group print-mode-exit-code node "${ROOT}/vinci/test/print-mode-exit-code.mjs"
# Phase-2 model-graded completion gate (verification ENABLED, grader stubbed): a needs-work/risky
# review reopens or pauses instead of letting a false "all done" through; grader errors are fail-safe.
run_group verification-review-integration node "${ROOT}/vinci/test/verification-review-integration.mjs"
# Interrupted mutations recover from durable session checkpoints and are not blindly replayed.
run_group checkpoint-integration node "${ROOT}/vinci/test/checkpoint-integration.mjs"
# Real process-death lane: kill after a write lands but before its tool result, then resume by task ID.
run_group checkpoint-process-integration node "${ROOT}/vinci/test/checkpoint-process-integration.mjs"
run_group undo-integration node "${ROOT}/vinci/test/undo-integration.mjs"
# Current/version-sensitive claims require live evidence, visible attribution, and semantic support.
run_group fact-grounding-integration node "${ROOT}/vinci/test/fact-grounding-integration.mjs"
# Completion cards render the verifier state rather than inferring success from tool exit alone.
run_group receipt-integration node "${ROOT}/vinci/test/receipt-integration.mjs"
run_group connection-retry-outcome node "${ROOT}/vinci/test/connection-retry-outcome.mjs"
run_group custom-turn-request-scope node "${ROOT}/vinci/test/custom-turn-request-scope.mjs"
run_group b2receipt-regression node "${ROOT}/vinci/test/b2receipt-regression.mjs"
run_group completion-receipt-integration node "${ROOT}/vinci/test/completion-receipt-integration.mjs"
# Durable project memory never changes a repository unless the user explicitly requested it.
run_group memory-integration node "${ROOT}/vinci/test/memory-integration.mjs"
# User-reported false completions append one idempotent local task event without starting the agent.
run_group report-wrong-integration node "${ROOT}/vinci/test/report-wrong-integration.mjs"
run_group verify-routing-integration node "${ROOT}/vinci/test/verify-routing-integration.mjs"
run_group acceptance-packaged-integration node "${ROOT}/vinci/test/acceptance-packaged-integration.mjs"
# No first-party test path enters the release archive. Builds two REAL tarballs (~15s each warm), so it
# is also the only lane that exercises package.sh under GNU tar in CI — the local suite runs bsdtar.
run_group package-first-party-tests node "${ROOT}/vinci/test/package-first-party-tests.mjs"
run_group remote-verdict-integration node "${ROOT}/vinci/test/remote-verdict-integration.mjs"
run_group accept-tool-integration node "${ROOT}/vinci/test/accept-tool-integration.mjs"
run_group accept-render-result-characterization node "${ROOT}/vinci/test/accept-render-result-characterization.mjs"
run_group receipt-remote-verdict node "${ROOT}/vinci/test/receipt-remote-verdict.mjs"
run_group accept-config-precedence node "${ROOT}/vinci/test/accept-config-precedence.mjs"
# /feedback keeps transcripts local, redacts both paths, and tolerates network failure.
run_group feedback-integration node "${ROOT}/vinci/test/feedback-integration.mjs"
# /support prints a terminal-safe URL and tolerates browser opener failures.
run_group support-command node "${ROOT}/vinci/test/support-command.mjs"
# /help lists the Vinci commands and the cross-surface ecosystem links.
run_group help-command node "${ROOT}/vinci/test/help-command.mjs"
# Every autonomous continuation layer honors one shared bounded-stop latch.
run_group automation-stop-integration node "${ROOT}/vinci/test/automation-stop-integration.mjs"
# Stalled plans (e.g. a user-cancelled step) stop paying for keep-working reminders.
run_group todo-stall-integration node "${ROOT}/vinci/test/todo-stall-integration.mjs"
# Structural loop/safety regressions use jiti so they run on the Node 22 CI floor too.
run_group loopbreak-integration node "${ROOT}/vinci/test/loopbreak-integration.mjs"
run_group loopbreak-continue-grant node "${ROOT}/vinci/test/loopbreak-continue-grant.mjs"
run_group loopbreak-ceiling-continue node "${ROOT}/vinci/test/loopbreak-ceiling-continue.mjs"
run_group cli4-action-cap node "${ROOT}/vinci/test/cli4-action-cap.mjs"
run_group cli4-queue-coexistence node "${ROOT}/vinci/test/cli4-queue-coexistence.mjs"
run_group verification-compound-preblock node "${ROOT}/vinci/test/verification-compound-preblock.mjs"
run_group compound-check-clears node "${ROOT}/vinci/test/compound-check-clears.mjs"
# A focused pass beside a failed or unrun required check is labeled partially verified, never complete.
run_group verification-partial-label node --test "${ROOT}/vinci/test/verification-partial-label.mjs"
run_group loopbreak-stop-message node "${ROOT}/vinci/test/loopbreak-stop-message.mjs"
run_group crew-loopbreak-integration node --test "${ROOT}/vinci/test/crew-loopbreak-integration.mjs"
# Failing read-only shell commands have their own bound and never get a later edit refused (R-s).
run_group loopbreak-readonly-failures node --test "${ROOT}/vinci/test/loopbreak-readonly-failures.mjs"
# #5/#6: no harness contradictions in unattended (`vinci -p`) runs — latch wording, hard stop ⇒ BLOCKED,
# finalization git commands exempt from the reserve (never push/network).
run_group unattended-harness-integration node "${ROOT}/vinci/test/unattended-harness-integration.mjs"
run_group guard-integration node "${ROOT}/vinci/test/guard-integration.mjs"
run_group guard-trust-order node "${ROOT}/vinci/test/guard-trust-order.mjs"
run_group input-images node "${ROOT}/vinci/test/input-images.test.mjs"
# Replay failed tool results offline; guidance must preserve raw errors without inventing their cause.
run_group guard-error-guidance-integration node --test "${ROOT}/vinci/test/guard-error-guidance-integration.mjs"
# Masked content (<vinci-secret>) can never match or overwrite raw file bytes.
run_group mask-edit-integration node "${ROOT}/vinci/test/mask-edit-integration.mjs"
run_group secret-handle-integration node "${ROOT}/vinci/test/secret-handle-integration.mjs"
run_group secret-handle-e2e node "${ROOT}/vinci/test/secret-handle-e2e.mjs"
# A network action never bundles local mutations under one approval.
run_group network-bundle-integration node "${ROOT}/vinci/test/network-bundle-integration.mjs"
run_group scope-integration node "${ROOT}/vinci/test/scope-integration.mjs"
# Mid-run steering amends the scope task; it never shrinks it to just the adjustment.
run_group scope-amendment-integration node "${ROOT}/vinci/test/scope-amendment-integration.mjs"
run_group shell-integration node "${ROOT}/vinci/test/shell-integration.mjs"
run_group header-path-boundary node --test "${ROOT}/vinci/test/header-path-boundary.mjs"
run_group shell-path-boundary node --test "${ROOT}/vinci/test/shell-path-boundary.mjs"
# Keep the SSRF production-import lane registered in this canonical harness; the adjacent pin test
# fails if this exact group is later dropped or silently redirected.
run_group search-ssrf-registration node "${ROOT}/vinci/test/search-ssrf-registration.mjs"
run_group repo-corpus-unit node "${ROOT}/vinci/test/ec2/repo-corpus-unit.mjs"
run_group aggregate-corpus-unit node "${ROOT}/vinci/test/ec2/aggregate-corpus-unit.mjs"
run_group verify-holdout-corpus-unit node "${ROOT}/vinci/test/ec2/verify-holdout-corpus-unit.mjs"
run_group aggregate-holdout-unit node "${ROOT}/vinci/test/ec2/aggregate-holdout-unit.mjs"
# Real fix commits become validated corpus fixtures (reverse-code patch, focused verify, staging).
run_group mine-fixtures-unit node "${ROOT}/vinci/test/mine-fixtures-unit.mjs"
# Core CLI boundaries keep the managed model surface closed; shorthand approvals retain reviewer context.
run_group coding-agent-cli-units node "${VITEST_CLI}" \
  --root "${ROOT}/packages/coding-agent" --run \
  "test/args.test.ts" "test/list-models.test.ts" "test/vinci-grader.test.ts" \
  "test/vinci-auth-ui.test.ts" "test/vinci-auth-guidance.test.ts" "test/vinci-recovery-guidance.test.ts" \
  "test/vinci-signin-link-safety.test.ts" "test/vinci-look.test.ts" \
  "test/assistant-message.test.ts" "test/suite/vinci-compaction-summary-guard.test.ts"
# Remaining integrations drive the REAL modules directly (Node 23+ strips TS types at load).
if node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>=23?0:1)'; then
  # bashIntent: the real "what it's doing" labels shown next to each shell command.
  run_group render-integration node --experimental-strip-types "${ROOT}/vinci/test/render-integration.mjs"
  # tool-name normalization: hallucinated synonyms (editor→edit) fold onto the real tool, guard-safe.
  run_group toolname-integration node --experimental-strip-types "${ROOT}/vinci/test/toolname-integration.mjs"
  # secret masking: API keys never painted across the screen in an edit diff / write preview.
  run_group mask-integration node --experimental-strip-types "${ROOT}/vinci/test/mask-integration.mjs"
  run_group mask-array-context node --experimental-strip-types "${ROOT}/vinci/test/mask-array-context.mjs"
  # streamed output (--mode json / rpc) holds back what the mask may still change, then masks it.
  run_group stream-masking-json node --experimental-strip-types --test "${ROOT}/vinci/test/stream-masking-json.mjs"
  run_group stream-masking-rpc node --experimental-strip-types --test "${ROOT}/vinci/test/stream-masking-rpc.mjs"
  # prompt-injection boundary: untrusted web content fenced so a page can't hijack the agent.
  run_group search-integration node --experimental-strip-types "${ROOT}/vinci/test/search-integration.mjs"
  # SSRF boundary: drive the real search extension through helper and WHATWG URL forms.
  run_group search-ssrf node --experimental-strip-types "${ROOT}/vinci/extensions/vinci-search.test.mjs"
  # offline scope: a user-stated "no online access" or --offline refuses the web tools.
  run_group search-offline-scope node --experimental-strip-types "${ROOT}/vinci/extensions/vinci-search-offline.test.mjs"
  # offline scope reaches crew helpers: childLaunch passes --offline on.
  run_group crew-offline-scope node --experimental-strip-types "${ROOT}/vinci/extensions/vinci-crew-offline.test.mjs"
  # command sandbox: real write confinement through macOS sandbox-exec or Linux bubblewrap.
  run_group sandbox-integration node --experimental-strip-types "${ROOT}/vinci/test/sandbox-integration.mjs"
  # session auto-naming: model title reply → tidy session name for the resume picker.
  run_group autoname-integration node --experimental-strip-types "${ROOT}/vinci/test/autoname-integration.mjs"
  # graduated trust: "always allow" persists per-project, exact-match only.
  run_group trust-integration node --experimental-strip-types "${ROOT}/vinci/test/trust-integration.mjs"
  # /preview: what to open (static site / dev app / nothing) so the user can see their result.
  run_group preview-integration node --experimental-strip-types "${ROOT}/vinci/test/preview-integration.mjs"
  # cachewatch: prefix-cache hygiene diagnostic — snapshot/analyze + never mutates the request.
  run_group cachewatch-integration node --experimental-strip-types "${ROOT}/vinci/test/cachewatch-integration.mjs"
  # toolload: deferred tool schemas — deferred-set resolution, active-set filter, load_tools activation.
  run_group toolload-integration node --experimental-strip-types "${ROOT}/vinci/test/toolload-integration.mjs"
  # outcome: the "did it work?" layer — /check registration + the non-programmer OUTCOME contract.
  run_group outcome-integration node --experimental-strip-types "${ROOT}/vinci/test/outcome-integration.mjs"
else
  echo "  ⚠ type-stripping integrations skipped — needs Node 23+"
fi
# Integration: vinci-crew git mechanic — worktree isolation + diff + apply (real git, no gateway).
run_group crew-integration node "${ROOT}/vinci/test/crew-integration.mjs"
run_group orchestrate-integration node "${ROOT}/vinci/test/orchestrate-integration.mjs"
run_group orchestrate-parts-integration node "${ROOT}/vinci/test/orchestrate-parts-integration.mjs"
run_group council-integration node "${ROOT}/vinci/test/council-integration.mjs"
# Integration: per-result context budget — read/grep/find keep tool output bounded (real modules).
run_group resultbudget-integration node "${ROOT}/vinci/test/resultbudget-integration.mjs"

echo
echo "── PACKAGED (exact archive, offline launcher) ────────"
run_group packaged-artifact-static node "${ROOT}/vinci/test/packaged-artifact-check.test.mjs"
run_group packaged-vocabulary env VINCI_PACKAGED_VOCABULARY_REUSE_BUILD=1 node "${ROOT}/vinci/test/packaged-vocabulary.mjs"
run_group packaged-runtime-contract-guard bash "${ROOT}/vinci/scripts/check-no-contracts-at-runtime.sh"
packaged_dir=""
if [ "${VINCI_TEST_LIST_GROUPS:-0}" != "1" ]; then
  packaged_dir="$(mktemp -d "${TMPDIR:-/tmp}/vinci-packaged-test.XXXXXX")"
fi
packaged_tgz="${VINCI_TEST_PACKAGED_ARTIFACT:-}"
if [ -z "${packaged_tgz}" ]; then
  packaged_command=(env -u VINCI_UPDATE_SIGNING_KEY -u VINCI_UPDATE_SEQUENCE -u VINCI_PACKAGE_REQUIRE_SIGNING VINCI_PACKAGE_REUSE_BUILD=1 bash "${ROOT}/vinci/package.sh" "${packaged_dir}")
  if run_group packaged-tarball "${packaged_command[@]}" && [ "${VINCI_TEST_LIST_GROUPS:-0}" != "1" ]; then
    packaged_version="$(node -e 'process.stdout.write(require(process.argv[1]).version)' "${ROOT}/vinci/identity.json")"
    packaged_tgz="${packaged_dir}/vinci-code-${packaged_version}.tgz"
    # Non-owning shards still need an archive as setup for their packaged tests.
    # Only the owning shard records packaged-tarball as a passing test group.
    if [ -n "${VINCI_TEST_SHARD:-}" ] && [ ! -f "${packaged_tgz}" ]; then
      packaged_setup_status=0
      supervise_group "${GROUP_TIMEOUT_SECONDS}" "${packaged_command[@]}" || packaged_setup_status=$?
      check_source_identity "packaged-setup"
      if [ "${packaged_setup_status}" -ne 0 ]; then
        echo "  ✗ packaged setup for shard \"${VINCI_TEST_SHARD}\" failed; rebuild the unsigned payload and retry."
        fails=$((fails + 1))
      fi
    fi
  fi
fi
if [ "${VINCI_TEST_LIST_GROUPS:-0}" != "1" ]; then
  mkdir -p "${packaged_dir}/unpacked"
fi
if [ "${VINCI_TEST_LIST_GROUPS:-0}" = "1" ] || { [ -n "${packaged_tgz}" ] && [ -f "${packaged_tgz}" ] && tar -xzf "${packaged_tgz}" -C "${packaged_dir}/unpacked"; }; then
  run_group packaged-artifact-imports node "${ROOT}/vinci/test/packaged-artifact-check.mjs" "${packaged_dir}/unpacked"
  packaged_boundary=()
  if [ "${VINCI_TEST_LIST_GROUPS:-0}" != "1" ] && [ "$(uname -s)" = "Darwin" ] && [ -x /usr/bin/sandbox-exec ]; then
    common_git="$(git -C "${ROOT}" rev-parse --git-common-dir)"
    case "${common_git}" in /*) ;; *) common_git="${ROOT}/${common_git}" ;; esac
    packaged_boundary=(--deny-source "${ROOT}" --deny-source "$(dirname "${common_git}")")
  fi
  run_group packaged-launch-artifact node "${ROOT}/vinci/test/packaged-launch-check.mjs" "${packaged_dir}/unpacked" ${packaged_boundary[@]+"${packaged_boundary[@]}"}
  run_group report-wrong-packaged node "${ROOT}/vinci/test/report-wrong-packaged.mjs" "${packaged_dir}/unpacked" ${packaged_boundary[@]+"${packaged_boundary[@]}"}
  run_group non-tty-output-packaged node "${ROOT}/vinci/test/non-tty-output-integration.mjs" "${packaged_dir}/unpacked"
  run_group runtime-cli-packaged node "${ROOT}/vinci/test/runtime-integration.mjs" "${packaged_dir}/unpacked"
else
  echo "  ✗ packaged-unpack: artifact \"${packaged_tgz:-<missing>}\" is unavailable. Rebuild the owned unsigned payload before retrying."
  fails=$((fails + 1))
fi
if [ "${VINCI_TEST_LIST_GROUPS:-0}" != "1" ]; then
  find "${packaged_dir}" -mindepth 1 -delete && rmdir "${packaged_dir}"
fi

echo
echo "── UI (headless xterm + faux model) ──────────────────"
# The trailing path is a filter, not a file: vitest still globs the whole root, and background
# Agents keep their git worktrees at .claude/worktrees/ INSIDE the repo. Those copies have no
# node_modules, so vitest collects them, fails to resolve their imports, and the run exits non-zero
# even though every real test passed. Exclude them — and restate the defaults, since --exclude
# replaces the built-in list rather than adding to it.
run_group ui-scenarios node "${VITEST_CLI}" \
  --root "${ROOT}" --run \
  --exclude '**/node_modules/**' --exclude '**/dist/**' --exclude '**/.claude/**' \
  "vinci/test/ui/scenarios.test.mjs"
run_group ui-fullscreen-journeys node "${VITEST_CLI}" \
  --root "${ROOT}" --run \
  --exclude '**/node_modules/**' --exclude '**/dist/**' --exclude '**/.claude/**' \
  "vinci/test/ui/fullscreen-journeys.test.mjs"
run_group ui-regular-bytes node "${VITEST_CLI}" --root "${ROOT}" --run --exclude '**/node_modules/**' --exclude '**/dist/**' --exclude '**/.claude/**' --pool=forks --maxWorkers=1 --no-file-parallelism --configLoader native --no-cache "vinci/test/ui/regular-bytes.test.mjs"
run_group ui-plain-bytes node "${VITEST_CLI}" --root "${ROOT}" --run --exclude '**/node_modules/**' --exclude '**/dist/**' --exclude '**/.claude/**' --pool=forks --maxWorkers=1 --no-file-parallelism --configLoader native --no-cache "vinci/test/ui/plain-bytes.test.mjs"

run_group ui-fixture-lifecycle node "${VITEST_CLI}" \
  --root "${ROOT}" --run \
  --exclude '**/node_modules/**' --exclude '**/dist/**' --exclude '**/.claude/**' \
  "vinci/test/ui/harness.test.mjs"

run_group ui-crew-view node "${VITEST_CLI}" \
  --root "${ROOT}" --run \
  --exclude '**/node_modules/**' --exclude '**/dist/**' --exclude '**/.claude/**' \
  "vinci/test/ui/crew-view.test.mjs"

run_group ui-crew-delivery node "${VITEST_CLI}" \
  --root "${ROOT}" --run \
  --exclude '**/node_modules/**' --exclude '**/dist/**' --exclude '**/.claude/**' \
  "vinci/test/ui/crew-delivery.test.mjs"

run_group ui-crew-status node "${VITEST_CLI}" \
  --root "${ROOT}" --run \
  --exclude '**/node_modules/**' --exclude '**/dist/**' --exclude '**/.claude/**' \
  "vinci/test/ui/crew-status.test.mjs"

echo
echo "── VISUAL (rendered TUI header via PTY) ──────────────"
# The native recorder drives a delayed local faux provider through script(1) to verify the active
# composer with the current motion settings, the continuation handoff, and completion.
if command -v script >/dev/null 2>&1; then
  if select_group native-pty; then
  visual_fails_before="${fails}"
  visual_started="${SECONDS}"
  visual_dir="$(mktemp -d)"
  # supervise_group, not run_group: this branch already owns its own pass/fail reporting below, so a
  # timeout must come back as a plain non-zero status (124) instead of being counted twice. The PTY
  # recorder drives a real CLI through script(1) and is exactly the kind of group that can wedge.
  visual_status=0
  supervise_group "${GROUP_TIMEOUT_SECONDS}" node "${ROOT}/vinci/test/ec2/capture-terminal.mjs" --output "${visual_dir}" --columns 80 --rows 24 >"${visual_dir}/capture.log" 2>&1 || visual_status=$?
  check_source_identity "native-pty"
  if [ "${visual_status}" -eq 0 ]; then
    startup="$(sed -n '1,80p' "${visual_dir}/80x24-startup.txt" 2>/dev/null)"
    continuing="$(sed -n '1,80p' "${visual_dir}/80x24-continuing.txt" 2>/dev/null)"
    complete="$(sed -n '1,80p' "${visual_dir}/80x24-complete.txt" 2>/dev/null)"
    vfail=0
    for needle in "Vinci Code" "% full"; do
      echo "${startup}" | grep -qF "${needle}" || { echo "  ✗ startup render missing: ${needle}"; vfail=1; }
    done
    echo "${startup}" | grep -qE '^[+╭][-─] Ready ' || { echo "  ✗ startup render missing the Ready composer border"; vfail=1; }
    echo "${continuing}" | grep -qE '^[+╭][-─] [.o*·•●] Thinking [-·] Continuing the task' || { echo "  ✗ continuation render missing active handoff"; vfail=1; }
    echo "${complete}" | grep -qE '^[+╭][-─] (Ready|Done|Not sure) ' || { echo "  ✗ completion render missing the settled composer border"; vfail=1; }
    for needle in "Visual test complete." "changed · +1 −1" "quiet" "lively"; do
      echo "${complete}" | grep -qF "${needle}" || { echo "  ✗ completion render missing: ${needle}"; vfail=1; }
    done
    # Engineer telemetry must NOT leak into the consumer footer.
    for banned in "(sub)" "(auto)"; do
      printf '%s\n%s\n%s\n' "${startup}" "${continuing}" "${complete}" | grep -qF "${banned}" && { echo "  ✗ footer leaks telemetry: ${banned}"; vfail=1; }
    done
    [ "${vfail}" -eq 0 ] && echo "  ✓ native PTY renders working + completed Vinci frames cleanly after $((SECONDS - visual_started))s" || fails=$((fails + 1))
  else
    echo "  ✗ native PTY capture failed:"
    sed -n '1,12p' "${visual_dir}/capture.log" | sed 's/^/      /'
    fails=$((fails + 1))
  fi
  find "${visual_dir}" -mindepth 1 -delete && rmdir "${visual_dir}"
  if [ "${fails}" -eq "${visual_fails_before}" ]; then
    record_group_pass native-pty
  fi
  fi
else
  echo "  ⚠ skipped — 'script' (PTY) not available on this system"
fi

echo
echo "── SMOKE (real CLI, headless) ────────────────────────"
if [ "${VINCI_TEST_LIST_GROUPS:-0}" = "1" ]; then
  return 0
elif [ "${VINCI_SKIP_SMOKE:-0}" = "1" ]; then
  echo "  ⚠ skipped — VINCI_SKIP_SMOKE=1 (offline validation)."
elif [ ! -f "${HOME}/.pi/agent/auth.json" ] || ! grep -q '"vinci"' "${HOME}/.pi/agent/auth.json" 2>/dev/null; then
  echo "  ⚠ skipped — not signed in (run 'vinci' then /login). Units still ran."
else
  # 1. Load + respond: exercises all extensions/patches + the provider/auth path.
  out="$(run_cli_supervised 90 bash "${VINCI}" -p "Reply with exactly this token and nothing else: SMOKE-OK")"
  smoke_status=$?
  check_source_identity "smoke-respond"
  if [ "${smoke_status}" -eq 0 ] && echo "${out}" | grep -q "SMOKE-OK"; then echo "  ✓ loads + agent responds"; else echo "  ✗ load/respond failed (exit ${smoke_status}):"; echo "${out}" | tail -5 | sed 's/^/      /'; fails=$((fails + 1)); fi

  # 2. Tool use end-to-end: force a real tool call and assert BOTH that a tool executed AND the answer
  #    lands. The probe names the `ls` tool explicitly and asks about README.md (present verbatim in
  #    the listing): models may answer curt yes/no prompts WITHOUT tools unless told which tool to run, and
  #    connects a terse listing to the answer only when the asked name appears verbatim in the result
  #    (the old probe failed when `ls vinci/bin` returned just "vinci").
  toolok=0
  for _ in 1 2 3; do
    out="$(run_cli_supervised 90 bash "${VINCI}" --mode json -p "Run the ls tool on the directory . now. Then, based on the tool result, reply with only YES or NO: does README.md exist in this project?")"
    smoke_status=$?
    check_source_identity "smoke-tool-use"
    if [ "${smoke_status}" -eq 0 ] && echo "${out}" | grep -q '"type":"tool_execution_end"' && echo "${out}" | grep -qi '"text":"yes'; then toolok=1; break; fi
  done
  if [ "${toolok}" -eq 1 ]; then echo "  ✓ tools fire end-to-end (tool executed + correct answer)"; else echo "  ✗ tool-use failed 3× (last exit ${smoke_status}):"; echo "${out}" | tail -5 | sed 's/^/      /'; fails=$((fails + 1)); fi
fi
}

# Listing uses the real group traversal and version conditions, with no build,
# dependency resolution, package creation, PTY capture, or credential inspection.
if [ "${VINCI_TEST_LIST_GROUPS:-0}" = "1" ]; then
  VITEST_CLI=""
  exec 3>&1
  run_test_groups >/dev/null
  exit "$?"
fi
if [ -n "${VINCI_TEST_GROUPS_FILE:-}" ]; then
  if ! : >"${VINCI_TEST_GROUPS_FILE}"; then
    echo "run.sh: cannot create group list \"${VINCI_TEST_GROUPS_FILE}\"; repair the artifact path and retry." >&2
    exit 1
  fi
fi
prepare_workspace
run_test_groups

echo
if [ "${fails}" -eq 0 ]; then echo "✅ all test groups passed"; else echo "❌ ${fails} test group(s) failed"; fi
exit "${fails}"
