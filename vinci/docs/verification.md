# Verification System

Making a small model's claims trustworthy.

Vinci's first acceptance traces used a 9B; Fort now raises the model ceiling without changing the
runtime problem. The recurring failure across real sessions is **overclaiming**: the model does
*some* work, then asserts a broad conclusion it didn't earn — "all actions are up to date" (two were
2–3 majors stale), "the AWS workflow is correct" (it can't host an SSR app on S3), "done" (the
grader said needs-work and it was dismissed). Prompting does not fix this — a guideline aimed
straight at it ("verify versions evenly") was added and the failure recurred the same day.

This doc is the design we build against. The principle: **trust the check, not the claim** — and make
the check one the model cannot see-around or narrate-past.

## The Three Flaws

The `review_changes` grader (`vinci-review.ts`) is the right idea with three concrete holes, and they
map 1:1 to observed failures:

1. **It reads the wrong artifact.** Its diff is `git diff HEAD` + `git diff --cached` — **untracked
   files are invisible**. The `.github/` workflows were untracked, so it graded leftover
   README/package.json and said "doesn't match the task." Correct verdict, wrong input.
2. **The grader is the same weak model that did the work** (`complete(currentModel, …)` — a 9B
   grading a 9B). It won't catch "S3 can't host SSR" when the worker didn't. The check's ceiling is
   the checker's ability.
3. **The verdict is advisory.** It's a tool the model calls and can ignore — dismissed twice with a
   rationalization. A check you can narrate past is not a check.

## Principles

1. Trust the check, not the claim — completion/correctness claims must be backed by an independent check.
2. The check reads the REAL state — untracked + staged + unstaged, and build/test where possible.
3. The checker should be stronger than the worker — escalate grading to the strongest serving tier,
   or have the grader use the tools (`library_docs`/`web_answer`/GitHub API) to fact-check.
4. The verdict is sticky — "needs work" is cleared by a fix + re-check, never by re-assertion.
5. Match cost to stakes — gate "done / up to date / correct", not "I read the file".
6. Ground checkable facts in tools — "v4 is latest" is a lookup, not an opinion.

## The Loop

```
claim (done / all up to date / correct)
  → detect (todo all-done transition, or overclaim language at message_end)
  → run an INDEPENDENT check on the REAL state
        ├─ diff grader over untracked + staged + unstaged   (fixes flaw #1)
        ├─ graded by strongest tier / grounded with tools   (fixes flaw #2)
        └─ optionally: build / test signal
  → passes → claim stands
  → needs-work → STICKY: inject the concrete failure, reopen, require fix + re-check  (fixes flaw #3)
```

The three fixes are the three flaws, in order. The shape is right; it leaks at each stage.

## Where Each Piece Lives

- **Flaw #1** — `lib/grader.ts` `gatherDiff()` includes untracked files
  (`git ls-files --others --exclude-standard`, content inlined as new-file blocks).
- **Flaw #2** — `GRADER_SYSTEM` instructs the grader to fact-check version/factual claims with the
  tools rather than judge from memory; escalate to a stronger tier when one is serving (tela).
- **Flaw #3** — two enforcement points, both system-run so the model can't skip them:
  - the todo "all-done" gate AUTO-RUNS the grader on the real state and reopens the task on "needs
    work" (Phase 1, `vinci-todo.ts`);
  - the **turn-end verification gate** (Phase 2, `agent-session.ts` §8): when a turn settles on a
    completion claim with real uncommitted changes, it grades the actual diff and, on "needs work",
    injects the findings and continues the turn — sticky even OUTSIDE the todo flow.
  The grader primitives are shared from core (`core/vinci-grader.ts`, re-exported), so both points and
  the explicit `review_changes` tool use one implementation. The tool is not a second automatic final
  check; core owns normal completion review, while `/review` and `review_changes` remain explicit.
  The full visible workspace diff supplies context; it does not prove that the latest request
  authored every change. Review attributes current-request work from observed session metadata and
  receives the shared direct-verification evidence. A read-only turn must not be blamed for
  pre-existing changes simply because they remain visible in Git.
  A literal, explicitly scoped `git diff --check -- <paths>` can supply supplemental formatting
  evidence, including an empty result, when the current request's paired local Bash result records
  exit zero in the verifier's working directory after the latest mutation. Only the latest matching
  attempt qualifies. This receipt never replaces a behavioral check or clears a failed verifier;
  substituted commands, ambiguous results and earlier-request receipts remain unqualified.
  An explicit current-user read-only assessment constraint keeps the assessment plan closed on
  `needs-work` or `risky`: report the independent findings without converting them into repair
  instructions. This does not accept the patch or clear a failed verifier. The supported constraint
  combines “This is a read-only verification/review/assessment request” with an explicit prohibition
  on editing any project file; quoted examples, plan text and earlier requests cannot establish it.
  A new user request authorizing repair restores the normal repair lane.
- **Runtime evidence state** — `vinci-verification.ts` records code mutations, concrete failed edits,
  and direct project checks independently of assistant prose. A failed check or unapplied edit remains
  `failed`, and a later successful edit becomes `stale`, until a direct post-edit check passes. Piped
  checks are never accepted as proof because their exit status can be hidden. Direct package scripts
  and local `node_modules/.bin` test runners are accepted, so a focused Mocha/Ava/Vitest-style command
  is not mistaken for exploration. Filtered or compound checks immediately append a safe direct
  command when one can be extracted, while unrelated chains such as `git stash && test` remain
  untrusted. Tool-free success prose
  while state is failed/stale is replaced by a bounded recovery turn; after two unsuccessful
  recoveries Vinci emits a deterministic `Blocked:` receipt instead of inventing success.
  A failed check in that read-only assessment closes with the failure and a `Blocked:` receipt,
  without a repair follow-up. A completed direct behavioral check takes precedence over filesystem
  guesses that a project has no verifier; the static-project unverified note requires an observed edit.
  `vinci-receipt.ts` renders and persists the terminal contract directly: verified code is `DONE`,
  changed code without a direct pass is `DONE-UNVERIFIED`, and a named decision with no unresolved
  required operation is `WAITING`. An unresolved required read, write, or command is `BLOCKED`,
  even when some changes landed, a check passed, or the final reply asks for a go-ahead. The reason
  names the first unresolved operation and target, with a count of any others; successful changed
  files remain recorded. A successful equivalent retry clears only that operation. Unrelated
  success, a different error, or success prose cannot clear it. A remote pass remains additional
  evidence and does not clear an unresolved local required operation. Completed read-only work
  remains `DONE`. The receipt and `/usage` label `WAITING` “Waiting for you” and `BLOCKED`
  “Stopped — needs you”; the editor shows `WAITING` or `BLOCKED`. Provider, check, and runtime stops
  remain `BLOCKED`. When a focused check passed while a required check remained unresolved, the
  receipt adds a “Partially verified” line naming that check — reporting `failed` when the required
  check ran and failed on the current tree, or `not run` when the code changed after it failed
  (freshness is tracked separately from the verification status) — unless an applicable current
  remote `VERIFIED_PASS` overrides the receipt to `Done` without a hard stop or unresolved required
  operation. In the same partial-verification case, the plan widget shows “Plan steps done —
  partially verified” instead of “Plan complete” both during the turn (from the live verification
  state and its process-local memo) and after the receipt (from the persisted task outcome). A
  compound preblock undo restores the process-local memo alongside the prior verification state,
  while durable restore and hydrate clear it; loopbreak refuses narrower checks against both failed
  and stale required checks without sending a completion control. The same non-context task record
  carries model-call,
  token, cache, provider/model, and locally estimated cost telemetry for `/usage` and `/task-info`.
  A plain confirmation such as `yes` or `go ahead` carries unresolved required work into the next
  turn until an equivalent successful result clears it. A go-ahead with additional words, or `no`,
  counts as a new request and does not carry that operation. Without an unresolved operation,
  confirmations keep their existing behavior. The existing closing-ask grammar can still mistake
  a quoted or negated ask for a needed decision. These rules apply to newly recorded outcomes;
  historical saved outcomes remain readable as recorded and are not repaired automatically.
- **Bounded-stop ownership** — loop breaking, plan continuation, goal continuation, todo continuation,
  and verification recovery share one process-wide latch in `lib/control.ts`. Once a no-progress
  boundary is reached, no other extension can silently restart the job; only the next real user
  instruction releases it.
- **Unattended mode (#5, #6)** — a `vinci -p` / `--mode json` run has no user to answer. Every
  extension that behaves differently without one detects it the same way, `isVinciUnattended(ctx)`
  in `lib/unattended.ts` (Pi's `ctx.hasUI`, false in print mode). Three consequences: (1) the
  no-progress latch blocks with an *unattended stop* reason ("… (unattended run: ending the task as
  BLOCKED)") instead of asking for an instruction nobody can give; (2) a latch block — or ANY harness
  refusal of a finalization step (the action reserves, the per-turn action ceiling, the error-streak
  and identical-repeat stops, the failed-review pause, the safety guard's checkpoint/broad-stage/
  secret gates) — is recorded through one helper as a **hard stop** in `lib/hard-stop.ts`, keyed by
  task, carried on the outcome record, and `buildVinciTaskOutcome` then refuses to close that task as
  anything but `BLOCKED` in any mode and from any state (`DONE`, `DONE_UNVERIFIED`, `WAITING`), with
  the stop text as its reason, whatever the closing message claims — and the receipt never remaps a
  hard-stop `BLOCKED` back to `DONE` on a remote `VERIFIED_PASS` (the verdict is noted alongside). A
  later *landed* stage/commit resolves a refusal-class stop (the model retried without the refused
  option); the latch is never resolved that way. The next real user instruction or a session start
  clears only the current task's stop. (3) Unattended, finalization-shaped bash commands — `git add`,
  `git commit`, `git status`, `git diff`; local git only; no `-C`/config-injecting globals, no
  editor/interactive/external-program options (`isVinciFinalizationCommand`, which shares its argv
  parser with the guard's checkpoint gate) — pass both action reserves, the action ceiling, and the
  latch, because the commit *is* the deliverable; `git push`, `gh`, and anything network-shaped stay
  reserved (the worker daemon publishes). Interactively every gate is unchanged.
- **Per-turn limit stops** — when the action ceiling or the read-only navigation ceiling stops a
  turn, the **recorded** stop sentence (`actionLimitStopReason` / `navigationLimitStopReason`) names
  the limit reached (`TURN_CALL_CEILING` / `READ_ONLY_NAVIGATION_CEILING`). The live in-turn UI
  warning omits the `continue` hint and tells the user to press `Escape` to step in.
  The blocked tool call itself returns `actionLimitStopReason(ctx)` on `TURN_CALL_CEILING` and
  `navigationLimitStopReason(ctx)` on `READ_ONLY_NAVIGATION_CEILING`, while the interactive terminal
  displays `"Vinci paused this action before it ran."` (with the matching block category such as
  `(action limit)` or `(lookup limit)`) on screen for `details.vinciBlocked` results
  (`ToolExecutionComponent`). The
  recorded stop sentence adds `" Type continue to start a fresh turn on the same task."` only in the
  interactive terminal (`ctx.mode === "tui"`), never in print, JSON, or RPC mode. However,
  `typedContinueGrantsFreshTurn` checks only `event.source === "interactive" && !event.streamingBehavior`:
  an idle bare `continue` starts a fresh turn in both the interactive terminal and print/JSON runs
  (whose prompts default to `source: "interactive"`), whereas a mid-stream `continue`
  (`streamingBehavior` set), an RPC `continue` (`source: "rpc"`), or an extension continuation keeps
  the spent budget. The one exception is the interactive terminal after a `TURN_CALL_CEILING` or
  `READ_ONLY_NAVIGATION_CEILING` stop: a `continue` typed while the answer is still streaming is held until the capped run settles and is
  then sent as one idle prompt, so it starts one fresh turn. `Escape` interrupts the run and discards
  the held `continue`. A qualifying idle `continue` resets per-turn counters and repeat/fixation maps
  (`seen`, `lastResultSig`, `failedMutationCalls`, `recent`) while preserving `task` and
  verification state (any non-extension, non-streaming input also clears stop latches). Print (`-p`)
  and JSON (`--mode json`) report only a `TURN_CALL_CEILING` stop on stderr with the recovery command
  `vinci -p -c "continue"` (use the same `--session-dir`). A blocked run exits with code 3. JSON also
  includes `vinciActionLimit` on the capped `agent_end`, with `limit` and `resumeCommand` fields. A
  `READ_ONLY_NAVIGATION_CEILING` stop has no stderr cap diagnostic or JSON limit field.
- **Source ownership** — `vinci-scope.ts` treats `node_modules` as read-only diagnostic evidence,
  blocks direct edits there, and mechanically appends bounded `git grep` evidence for tracked project
  imports, wrappers, and configuration before a project-level fix. A mutation is blocked until every
  surfaced source candidate has been inspected; metadata and test references remain evidence but do
  not become mandatory reads. `vinci-loopbreak.ts`
  adds an ownership checkpoint when 16 tool calls have elapsed without a successful mutation, then
  allows two grace calls before reserving the remaining runway for an owning edit, one focused check,
  or an honest answer.
- **Edit recovery evidence** — the core edit tool remains strict and atomic, but a failed multi-edit
  now names matched and missing entries, states that nothing applied, and returns a bounded nearest
  current-file excerpt. This converts “whitespace trouble” guessing into a source-local retry without
  risking fuzzy or partial writes.
- **Current-fact evidence gate** — `vinci-factcheck.ts` detects settled assertions whose answer
  depends on current versions, releases, support status, recommendations, dates, or pricing. The
  current user request must contain successful `library_docs`, `web_fetch`, or `web_answer` evidence,
  and the final answer must visibly attribute the URL/live source. `web_search` is discovery-only
  because snippets can be stale. Missing evidence gets one bounded continuation; a second unsupported
  assertion is replaced with a deterministic uncertainty statement. A separate short-context Fort
  call then grades the proposed answer against bounded live-evidence excerpts as `supported`,
  `unsupported`, or `unclear`; an unsupported verdict gets one correction turn and remains sticky on
  repetition. The checker receives evidence as untrusted JSON data, shares the session affinity, and
  records its response model as non-context provenance. Kill switches:
  `VINCI_NO_FACT_GROUNDING=1` and `VINCI_NO_FACT_GRADER=1`.

## Honest Boundary

Reliably catches: claimed-done-but-diff/build-fails, graded-the-wrong-artifact, dismissed-the-check.
Does NOT by itself catch deep architectural wrongness (S3-can't-host-SSR) unless the checker in flaw
#2 is genuinely capable — so the ceiling is the grader's ability, which is why "stronger tier /
tool-grounded" is load-bearing and why this ultimately leans on the serving-side reasoning parser.
**This makes overclaiming expensive and mostly caught; it does not make any model infallible.**

The current-fact gate now checks retrieval, visible attribution, and semantic support against the
retrieved excerpts. Its ceiling is still the Fort checker's judgment and the coverage of the source
material supplied to it. If the independent checker is unavailable, Vinci warns and degrades to the
Phase 3a retrieval-plus-attribution gate instead of blocking an otherwise grounded answer; the TUI
shows the warning and the session retains the unavailable verdict. Sealed live calibration is still
required for multi-claim coverage, false positives, latency, and cost.

## Canonical verdicts and distribution

`vinci/extensions/lib/canonical-verdicts.ts` owns the public attempt/verdict vocabulary, local
types and membership checks. Verification parsing, recording and current-verdict selection use
that authority. A failed or cancelled remote verification is an attempt, which does not replace
an issued verdict; a pass, block or conditional result can issue a verdict. The compatible
`task-outcome.currentRemoteVerdict` entry point delegates to the shared selection logic.

`canonical-verdicts-contract.mjs` checks the local values and membership behavior. Optional
`private-contracts-drift.mjs` and its separate type configuration compare those values and types
against independently installed private packages. Public installation, runtime and typechecking
do not depend on them. Missing comparison packages produce an explicit SKIP; selecting
`VINCI_REQUIRE_PRIVATE_CONTRACTS=1` requires the comparison instead. These checks do not establish
a hosted Work service or remote verification trust.

Build output can contain both bundled extensions under `vinci/dist/extensions` and plain emitted
helpers beside `vinci/extensions/lib` loaded by coding-agent core. Both paths need the same public
dependency boundary. `check-no-contracts-at-runtime.sh` checks manifests, source imports, built
files and the actual archive for private runtime dependencies/imports; the archive excludes the
private package scope. Local values are distributed directly rather than fetched at launch.

The offline harness also checks packaged vocabulary and launches the actual unpacked CLI against
a local faux provider. The release workflow qualifies the exact tested archive before signing it.
The local macOS source-data boundary uses paired consumer controls to expose fallback reads from
the development checkout while keeping ancestor metadata available. These are packaged startup
and dependency measurements; they do not qualify real-provider completion or deployed admission.

## Build Phases

- **Phase 1 (done):** flaw #1 (untracked) + flaw #2 (tool-grounded grader prompt) + flaw #3
  auto-run-on-done + reopen. Shared grader used by both `vinci-review` and `vinci-todo`.
- **Phase 2 (done):** sticky turn-blocking outside the todo flow — the turn-end gate in
  `agent-session.ts` §8 detects a completion claim (`looksLikeCompletionClaim`) with uncommitted
  changes, grades the real diff, and on "needs work" injects the findings and continues the turn so it
  can't be narrated past (kill switch `VINCI_NO_VERIFY=1`). Grader primitives moved to core
  (`core/vinci-grader.ts`, re-exported) so core + both extensions share ONE implementation without
  stacking a redundant model-invoked final review.
- **Phase 2b (done):** command-result ownership — `vinci-verification.ts` makes real check outcomes
  and unapplied edit failures sticky across mutations, rejects output-filtering pipelines as evidence,
  and allows only a direct pass or a precise blocker to settle a changed-code turn.
  `vinci-workspace.ts` supplies the bounded dirty-tree snapshot that the Express acceptance run showed
  was missing.
- **Phase 2c (done):** bounded recovery ownership + source ownership — one shared stop latch prevents
  autonomous layers from restarting a stopped turn, installed dependency code is mechanically
  read-only evidence rather than an editable target, and tracked dependency source candidates must be
  inspected before mutation.
- **Phase 3a (done):** current/version-sensitive answer gate — live docs/page/answer evidence plus
  visible attribution, one bounded recovery, and deterministic withholding when it cannot be
  grounded.
- **Phase 3b (done):** a bounded, independent Fort call grades the proposed answer against only the
  current request and live-evidence excerpts. Unsupported or unclear claims get one correction and
  then deterministic withholding; checker unavailability degrades visibly to Phase 3a. Focused faux
  provider tests cover support, contradiction, ambiguity, prompt injection, payload bounds, recovery,
  and checker-model provenance. Remaining work is sealed live calibration, not gate implementation.
