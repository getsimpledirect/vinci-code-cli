# Core patches

Vinci Code is a **thin fork** — almost everything lives additively in `vinci/` (extensions) and
in new `packages/**/vinci-*.ts` files, none of which can conflict on a sync. What *can* conflict is
this small set of **inline edits** to upstream core files: behaviors that genuinely can't be done
from an extension/config, plus one default-preserving test seam. Product behavior is gated on
`VINCI_CODE=1` (set by `vinci/bin/vinci`), so **upstream behavior is byte-identical when the env is
unset**, except for the [listed ungated divergences](#ungated-divergences-from-upstream) — apart
from those, a plain `pi` is unaffected, and the edits are cheap to re-apply on rebase.

## The `[vinci]` marker (how sync stays safe)

**Every inline patch carries a `[vinci]` tag in a nearby comment.** That makes the whole conflict
surface greppable, so after a sync you can confirm nothing was dropped:

```bash
git grep -n '\[vinci\]' -- packages/          # every inline patch site
git grep -l '\[vinci\]' -- packages/ | grep -v /vinci-   # the patched FILES (should match the table below)
```

`vinci/sync-upstream.sh` enables **`git rerere`** (so each conflict is resolved once, then replayed
forever) and prints this file count after every rebase as a completeness check. **When you add a NEW
inline patch, tag it `[vinci]` and add its file to the table below** — that's the contract that keeps
syncing painless. (Rule of thumb: prefer a new `vinci-*.ts` file or an extension over an inline edit;
only patch core when there's no hook.)

## Complete inventory — every inline-patched file

| File | What the `[vinci]` edit does | § |
|---|---|---|
| `agent/src/agent-loop.ts` | Canonicalize tool-name synonyms (`editor`→`edit`), and export the pure synonym lookup (`vinciCanonicalToolName`) the streamed-output mask classifies calls by; repair double-encoded arguments before validation; mark Vinci-blocked results for private display handling; forward plain-object `error.details` on thrown tool errors (#149) | 20,23 |
| `agent/src/types.ts` | `tool_hooks_start` agent event so a hung extension hook can be timed and killed | — |
| `ai/src/api/openai-completions.ts` | Mark failed/blocked tool results with an explicit `ERROR —` prefix on the wire | 15 |
| `ai/src/utils/retry.ts` | Keep 401, invalid API key, 402, and refusal errors non-retryable despite transient gateway wording | — |
| `ai/src/index.ts` | Export the completion-status classifier used by Vinci's supplemental LLM call sites | — |
| `ai/src/providers/all.ts` | Capability-based model selection helpers, so catalog churn cannot break the build | — |
| `ai/src/providers/opencode-go.ts` | Wire `openai-responses` on opencode-go so the build compiles | — |
| `ai/src/types.ts` | `serviceTier` on `AssistantMessage`: the tier the gateway actually served (priority badge) | — |
| `ai/src/utils/error-body.ts`, `overflow.ts` | Carry the gateway's machine-readable error code; a billing `request_too_large` is not a context overflow | 12 |
| `ai/src/utils/event-stream.ts` | Reject the final-result promise when a stream ends without a final result, instead of hanging | — |
| `coding-agent/package.json` | `piConfig.name: "vinci"` — window title / `APP_NAME` (JSON, so no inline tag) | 9 |
| `coding-agent/src/cli/args.ts` | Hide provider/model/BYOK controls from Vinci help; reject malformed output modes before runtime startup; disclose fullscreen copy-on-select in Vinci help | 4,6,26 |
| `coding-agent/src/cli/list-models.ts` | Restrict Vinci's non-interactive model listing to the managed provider | 4 |
| `coding-agent/src/cli/config-selector.ts` | Append-only `selectPlainConfig` path under `VINCI_CODE=1` + plain/screen-reader presentation, without TUI or bracketed paste (#204) | — |
| `coding-agent/src/cli/project-trust.ts` | Default startup project-trust and Yes/No confirm selectors to their non-saving option (#208) | — |
| `coding-agent/src/cli/session-picker.ts` | Route `selectSession` through `selectPlainSession` under `VINCI_CODE=1` + plain/screen-reader presentation (#204) | — |
| `coding-agent/src/cli/startup-ui.ts` | Export `isOfficialDistribution` so the upstream test suite can be made fork-aware; optional `initialIndex` on `showStartupSelector` (#208); append-only `showFirstTimeSetup`, `showStartupSelector`, and `showStartupInput` paths under `VINCI_CODE=1` + plain/screen-reader presentation (#204) | — |
| `coding-agent/src/core/agent-session.ts` | Small-window compaction `keepRecentTokens`; auto-continue after threshold compaction AND after a length-cut reply; turn-end verification gate (Phase 2); default active tools incl. grep/find/ls; mask malformed tool-argument diagnostics before events and persistence; name a retry cancelled by new input, compaction, or an extension-triggered turn on the terminal `agent_end` (`retryCancelled`, #166, #183); `sendCustomMessage` `newRequest` option marks the triggered turn's `agent_start` (#170); `flushHeldRetryOutcomeSync()` synchronously flushes opt-in held-retry handlers with `_emit` suppressed before a dead-terminal exit (#179); expose `isPreparingPrompt`, include held/deferred preflight prompts in queue getters/`pendingMessageCount`/`queue_update`, and cancel them in `clearQueue()` (#190); carry `sourceLeafId` and `sourceBranchRevision` on terminal `agent_end` events and forward `{ parentId, keepLeaf }` on `appendEntry` (#192) | 7,8,10,13 |
| `coding-agent/src/core/agent-session-runtime.ts` | Fd-bound `/import`: preflight/copy/open via `fstat`-verified descriptors inside a private staging directory with atomic no-replace `linkSync` publish (#132) | — |
| `coding-agent/src/core/extensions/runner.ts` | Default the extension overlay-focus query to false outside interactive UI; `emitEmergencyHeldRetryFlushSync()` runs opt-in `agent_end_emergency_flush` handlers synchronously with `hasUI: false` and a bounded deadline (#179) | — |
| `coding-agent/src/core/extensions/types.ts` | Expose an optional overlay-focus query to extensions; optional `AgentEndEvent.retryCancelled` (#166, #183); `newRequest` send option and `AgentStartEvent.newRequest` (#170); `AgentEndEmergencyFlushEvent` (`agent_end_emergency_flush`) for dead-terminal retry flush (#179); optional `AgentEndEvent.sourceLeafId` / `sourceBranchRevision` and `AppendEntryOptions` (`parentId`, `keepLeaf`, #192) | — |
| `coding-agent/src/core/vinci-grader.ts` | Shared grader core (verification system): untracked-aware diff, skeptical prompt, verdict parse, completion-claim detector — one check for core + `vinci-review`/`vinci-todo` | 8 |
| `coding-agent/src/core/vinci-sandbox.ts` | Refuse renaming the ancestor directories the user could replace, of each link on a protected startup file's chain (macOS seatbelt; denied after explicit file grants); plan FD-3 startup token and live Seatbelt kernel denial monitor for structured `sandboxDenied` signals (#149) | — |
| `coding-agent/src/core/auth-guidance.ts` | Warm managed sign-in copy; selected-provider credential guidance through `/other` | 4,9 |
| `coding-agent/src/core/slash-commands.ts` | Register the Vinci-only `/other` command for autocomplete | 4 |
| `coding-agent/src/core/keybindings.ts` | Free `shift+tab` for the Auto/Plan cycle | 11 |
| `coding-agent/src/core/sdk.ts` | One-line call into `vinci-degroove.ts` — collapse identical failed-call loops in the model's context view | 19 |
| `coding-agent/src/core/system-prompt.ts` | Drop the blanket "Be concise" guideline — the Vinci pack owns the voice (narration) | 16 |
| `coding-agent/src/core/tools/bash.ts` | Mask secrets in on-screen command output (`cat .env`); emit structured `sandboxDenied`/`sandboxDenialReason` details from OS sandbox signals on non-zero exit (#149) | 13 |
| `coding-agent/src/core/tools/index.ts` | Export `BashExecutionError` for structured bash error details (#149) | — |
| `coding-agent/src/core/tools/edit.ts` | No edit-panel background; keep atomic multi-edits source-local | 17,24 |
| `coding-agent/src/core/tools/edit-diff.ts` | On failed atomic edits, report per-entry matches and bounded current-file evidence | 24 |
| `coding-agent/src/core/tools/write.ts` | Mask secret-looking values in a write preview | 13 |
| `coding-agent/src/core/tools/vinci-result-budget.ts` | Tighter per-result truncation budget for a 9B (env-tunable) | 21 |
| `coding-agent/src/core/tools/read.ts`, `grep.ts`, `find.ts` | Apply the Vinci result budget; steer `read` to grep over offset-paging; omit raw SGR bold escapes on `[skill]` labels when `theme.getColorMode() === "none"` (#194) | 21 |
| `coding-agent/src/index.ts` | Export `vinciMaskEnabled`/`vinciMaskSecrets` for the render extension; export `copyToClipboardWithRoute` for the vinci-copy picker's route-aware status; export `BashExecutionError`, `vinciSandboxPlan`, `VinciSandboxDenialReason`, and `VinciSandboxInvocation` (#149) | 13 |
| `coding-agent/src/main.ts` | Auto-resume the recent session on interactive relaunch (TTY-gated; opens the validated session); gate the fullscreen startup clipboard environment override; pass `"none"` color mode to `initTheme` in plain presentation (#194) | 6,14 |
| `coding-agent/src/migrations.ts` | Omit chalk SGR styling on deprecation warnings under `VINCI_CODE=1` + plain/screen-reader presentation (#194) | — |
| `coding-agent/src/modes/interactive/components/assistant-message.ts` | Friendly errors + display-mask prose/thinking incrementally via `VinciIncrementalMasker` (#211); omit OSC 133 zone marks in plain/screen-reader presentation (#194) | 12,13 |
| `coding-agent/src/modes/interactive/components/branch-summary-message.ts`, `compaction-summary-message.ts`, `custom-message.ts`, `skill-invocation-message.ts`, `tree-selector.ts` | Omit raw SGR bold/reset literals when `theme.getColorMode() === "none"` (#194) | — |
| `coding-agent/src/modes/interactive/components/user-message.ts` | Omit OSC 133 zone marks in plain/screen-reader presentation (#194) | — |
| `coding-agent/src/modes/interactive/theme/theme.ts`, `theme-controller.ts` | Optional `"none"` color mode override for registered themes and `{ plain }` controller option skipping OSC 11 / DSR 996n / `?2031h` queries (#194) | — |
| `coding-agent/src/modes/interactive/components/diff.ts` | Mask secrets in edit diffs on screen; GitHub-style row tints on added/removed lines | 13,18 |
| `coding-agent/src/modes/interactive/components/footer.ts` | Friendly model name; drop the provider badge | 10 |
| `coding-agent/src/modes/interactive/components/model-selector.ts` | Friendly names, lazy public catalogue details, offline fallback and Vinci-first grouping in `/model` | 4,10 |
| `coding-agent/src/modes/interactive/components/session-selector.ts` | Time-first resume rows + calm header | 14 |
| `coding-agent/src/modes/interactive/components/settings-selector.ts` | Lean regular settings (theme only); fullscreen mode/copy controls with a read-only environment override | 6,9 |
| `coding-agent/src/modes/interactive/components/status-indicator.ts` | Reframe the compaction spinner label | 9 |
| `coding-agent/src/modes/interactive/components/tool-execution.ts` | Tight tool spacing, semantic fallback rows for custom tools, and private display handling for blocked control guidance | 17,23 |
| `coding-agent/src/modes/interactive/interactive-mode.ts` | `/login`→vinci, Ctrl+C window, clean launch, `/model` filter, lean `/` menu; injectable terminal/process-handler seam for offline UI tests; expose active overlay focus to extensions; post-login ecosystem pointer; fullscreen copy policy, selection-only copy, restart notice, LINE padding option, custom-modal mouse policy, first-copy disclosure, route-aware `/copy` status, and safe non-saving default on `/other` selector (#208); invoke `flushHeldRetryOutcomeSync()` before `process.exit(129)` in `emergencyTerminalExit()` (#179); route submissions during `isPreparingPrompt` through queued `prompt()`, restore held/queued messages on Escape when `pendingMessageCount > 0`, and re-render after restore (#190); append-only `plain` mode (`appendOnly` TUI, `"none"` theme, no OSC 0/9;4/11/133/8 or repaints) under `VINCI_CODE=1` + plain/screen-reader presentation (#194) | 1–6,22,25 |
| `coding-agent/src/modes/rpc/rpc-client.ts` | Settle `waitForIdle`/`collectEvents` (and release their timers) when the agent process dies or is stopped — a pure upstream bugfix, not env-gated | — |
| `coding-agent/src/modes/rpc/rpc-mode.ts` | Default the extension overlay-focus query to false when no local overlay exists; mask every string the RPC mode writes (events, command responses, extension UI requests and errors), normalised then masked; hold each streamed body whole (text and thinking until the block ends, every tool call's argument text until the call ends, tool output until `tool_execution_end`), released once, masked, at its end or on every other end path (a call whose name has not arrived is held the same way); an interrupted call's argument values that may have been cut are the placeholder, whole, in its final events and in the transcript responses; a tool's latest partial result is written once, as the placeholder, before an end that does not carry all of it or on an exit path; held bodies are bounded (1 MiB of retained bytes, 10 minutes checked on every event) and a body cut at a bound, deadline or exit path is the placeholder, never a prefix; a SIGTERM exit after such a release drains stdout (bounded at 1s); mask the `get_messages`, `get_last_assistant_text`, `get_entries` and `get_tree` responses the same way (ids and tree structure unchanged) | 13 |
| `coding-agent/src/modes/print-mode.ts` | Mask secrets in `-p` text + `--mode json` output (each streamed body held whole until its block, call or tool result ends, then written once, normalised and masked, or as the placeholder when it was cut at a bound, the deadline or an exit path (cut by an error, an abort or the length limit: its complete lines, masked, then the placeholder), on every end path, including the liveness-watchdog exit, which stops taking events before its flush; an interrupted call's arguments over-masked in its final events); preserve verification-blocked exit 3 for a truncated final response | 13 |
| `coding-agent/src/core/compaction/branch-summarization.ts`, `compaction.ts` | Optional `__vinciRecordTaskCall` hook so Vinci can record summarization/compaction calls (no-op when absent); under `VINCI_CODE=1` a reply without any section title is not stored as a summary, and `agent-session.ts` sends no automatic "continue" after a failed one (CLI-156) | 8 |
| `coding-agent/src/core/model-resolver.ts` | Managed-class aliases (Fortissimo resolves to Forte) for provider `vinci` only | — |
| `coding-agent/src/core/session-manager.ts` | Shared verification-state entries and record framing for the turn-end verification gate; support `{ parentId, keepLeaf }` on `appendCustomEntry()` and expose monotonic `getBranchRevision()` so late off-branch entries stay on their own branch without moving the active leaf (#192); add `loadSessionFromFd` and `SessionManager.openFromFd` for fd-bound session loading (#132) | 8 |
| `coding-agent/src/core/settings-manager.ts` | Other providers default off; global `/other` preference with environment overrides; thinking hidden by default; global first-copy disclosure acknowledgement | 4,6 |
| `coding-agent/src/modes/interactive/components/config-selector.ts` | Expose `PlainConfigItem` projection and scope accessors so `selectPlainConfig` reuses TUI toggle and state semantics (#204) | — |
| `coding-agent/src/modes/interactive/components/countdown-timer.ts` | `ElapsedTimer` for live compaction progress | — |
| `coding-agent/src/modes/interactive/components/extension-selector.ts` | Report the rows/width left after widgets and footer so approval context stays reviewable in small terminals; optional clamped `initialIndex` (#208) | — |
| `coding-agent/src/modes/interactive/components/trust-selector.ts` | Open undecided `/trust` selectors under `VINCI_CODE=1` on a non-saving option (#208) | — |
| `coding-agent/src/modes/interactive/components/content-overlay.ts` | Omit mouse-tracking CSI escapes when `tui.appendOnly` is true (#194) | — |
| `coding-agent/src/modes/interactive/components/login-dialog.ts`, `oauth-selector.ts` | Vero sign-in copy under `VINCI_CODE=1`; omit OSC 8 hyperlinks when `tui.appendOnly` is true (#194) | 9 |
| `coding-agent/src/utils/tools-manager.ts` | Strict offline download refusal, optional online bootstrap (`VINCI_TOOL_BOOTSTRAP`), pinned tool assets (`VINCI_TOOL_PIN_*`), sandboxed child env | 9 |
| `coding-agent/src/utils/ansi.ts` | `vinciStripControlText`: the one control-string normaliser (DCS, APC and PM strings, then `stripVTControlCharacters`) shared by the assistant error view and the streamed-output masker | 13 |
| `tui/src/components/markdown.ts` | Render fenced code as shaded, indented lines with no ``` delimiters under `VINCI_CODE=1` | — |
| `tui/src/components/editor.ts`, `input.ts` | Omit `CURSOR_MARKER` and SGR 7 inverse fake cursor when `TUI.appendOnly` / `InputOptions.plain` is active (#194) | — |
| `tui/src/terminal.ts` | Default-preserving `TerminalStartOptions.plain` option suppressing bracketed paste, Kitty protocol queries, cursor control, erase, title, and progress escapes (#194) | — |
| `tui/src/tui.ts` | Default-preserving `TuiOptions.appendOnly` option: append-only `doAppendOnlyRender()` with no `SEGMENT_RESET` (OSC 8/SGR 0), no OSC 11 / DSR 996n / `?2031h` queries, no cursor control, and no resize repaints (#194) | — |
| `tui/src/tui-alt-screen.ts` | Default-preserving host options for LINE-only padding trimming and custom-modal mouse ownership; InteractiveMode enables them only under `VINCI_CODE=1`, with no Vinci environment reads in TUI | 6 |

The `§` column points at the detailed rationale below (— = self-explanatory from the in-code
`[vinci]` comment). §13 is the cross-cutting display-only secret masking (the masker itself lives in
the new file `core/vinci-mask-secrets.ts`; these files just call it on their render path).

When `vinci/sync-upstream.sh` rebases and one of these conflicts, re-apply the marked block
(search the file for `[vinci]`).

The completeness check above has three known differences from this table, all expected:
`coding-agent/package.json` has no tag (JSON); `vinci-*` files carry tags but are excluded by
`grep -v /vinci-` (they are new files, not inline edits); and test files may carry the tag
(`tui/test/markdown.test.ts` tests the markdown patch; `coding-agent/test/provider-visibility.test.ts`
and `vinci-byok.test.ts` contain `[vinci]` as UI text). Run the check on `src/` paths to compare
against the table: `git grep -l '\[vinci\]' -- 'packages/*/src/**' | grep -v /vinci-`.

## Ungated divergences from upstream

- **Session-file framing** (`packages/coding-agent/src/core/session-manager.ts:630-636`,
  `:778-785`; [persistence contract](docs/persistence.md);
  `packages/coding-agent/test/session-manager/framing-compat.test.ts:41`): plain `pi` from this
  fork writes framed non-header records. Bare `JSON.parse` consumers, including upstream-shaped
  readers, see exactly one extra boolean `__vinci_record_start: true` key per record; the fork
  strips it on load. Framing is intentionally independent of `VINCI_CODE` so truncation detection
  and the persistence format apply consistently to every session written by the fork.
- **Tool downloads** (`packages/coding-agent/src/utils/tools-manager.ts:55-65`, `:368-412`):
  pinned releases and SHA-256 verification before extraction apply to every user. This deliberate
  supply-chain hardening is not gated on `VINCI_CODE` because download integrity protects all users.
- **Managed-class aliases** (`packages/coding-agent/src/core/model-resolver.ts:9-17`, `:29-38`):
  core imports `vinci/extensions/lib/vinci-class.ts`; `isManagedVinciProvider` gates aliases on the
  provider name `vinci`, not `VINCI_CODE`. Managed model names must resolve consistently for SDK
  and plain `pi` callers selecting that provider.
- **Safe selector defaults** (`packages/coding-agent/src/cli/project-trust.ts`,
  `packages/coding-agent/src/modes/interactive/interactive-mode.ts` `showExtensionConfirm` / `createProjectTrustContext`,
  `packages/coding-agent/src/modes/interactive/components/extension-selector.ts`):
  project-trust and Yes/No confirm selectors open highlighted on their non-saving / `"No"` option
  unconditionally so a single or typed-ahead `Enter` never saves trust or confirms a consequential action
  (#208). `ExtensionSelectorComponent` retains `initialIndex = 0` by default for callers that omit it.
- **Structured tool error details** (`packages/agent/src/agent-loop.ts:832-846`):
  `executePreparedToolCall` forwards plain-object `error.details` from thrown tool errors (such as
  `BashExecutionError`) into `createErrorToolResult` regardless of `VINCI_CODE`, while ignoring arrays
  and primitives so callers receive `{}` when no details object was attached (#149).

## 1. `/login` goes straight to Vinci (no provider picker)

`packages/coding-agent/src/modes/interactive/interactive-mode.ts` → `showOAuthSelector()`.
The built-in OAuth providers (anthropic / openai-codex / github-copilot) are **sticky** —
`unregisterOAuthProvider` restores them and `resetOAuthProviders` re-seeds them — and the
`/login` handler is hardcoded, so there's no extension hook. Under `VINCI_CODE=1`, with other
providers off (the default), we skip the picker and open Vinci login directly. Opting in with
`/other` restores the authentication-method and provider selectors:

```ts
if (process.env.VINCI_CODE === "1" && !this.settingsManager.getShowOtherProviders()) {
  void this.showLoginDialog("vinci", "Vinci"); return;
}
```

## 2. Ctrl+C twice to exit — friendlier window

`interactive-mode.ts` → `handleCtrlC()`. Pi already exits on a double Ctrl+C, but the window
is 500ms (a fast double-tap). Under `VINCI_CODE=1` we widen it to 1500ms so a natural
"Ctrl+C, Ctrl+C" exits.

```ts
const windowMs = process.env.VINCI_CODE === "1" ? 1500 : 500;
```

## 3. Clean launch — hide the resource-listing dump

`interactive-mode.ts` → the `if (showListing)` block that prints
`[Context] / [Skills] / [Prompts] / [Extensions] / [Themes]` at startup. Fine for hacking on
Pi, clutter for a product launch. Gated off under `VINCI_CODE=1`:

```ts
if (showListing && process.env.VINCI_CODE !== "1") { … }
```

## 4. Vinci-first model surfaces and explicit provider opt-in

`core/settings-manager.ts` defaults `showOtherProviders` to false. `/other` in
`interactive-mode.ts` shows the effective state, confirms a toggle and saves it globally.
The environment overrides the saved preference in both directions. `core/slash-commands.ts`
adds one discoverable entry, hidden outside Vinci mode; `vinci-help.ts` adds its help row.
`core/auth-guidance.ts` points other-provider users to `/other`, then `/login`.

Under `VINCI_CODE=1`, `interactive-mode.ts` and `model-selector.ts` filter to Vinci by default.
With opt-in, they group every Vinci entry first, including scoped and searched lists; the picker
labels the two groups. Plain Pi keeps its existing order, hint and login selectors.
`cli/list-models.ts` already uses the same visibility setting for its local catalogue listing.

`model-selector.ts` lazily loads public `GET /api/models` through the shared links module and
`vinci/extensions/lib/model-catalogue.ts`, once per process with a 1500 ms timeout and injectable
fetch. Only Mezzo and Forte details are accepted; Auto keeps "your plan's default". Failed or
malformed responses show plain names and "model details unavailable offline" without a pinned
occupant. Registration supplies plain Auto, Mezzo and Forte names to existing footer/usage consumers.

`cli/args.ts` still hides provider controls from Vinci help. At the launcher boundary, Vinci
provider and class flags are accepted case-insensitively, including equals syntax and `vinci/`
prefixes. Other-provider flags and `--api-key` exit 2 unless explicitly opted in. Fortissimo
remains an alias of Forte; Auto remains the default. Internal qualification lanes are unchanged.

## 5. Lean `/` command menu

`interactive-mode.ts` → the `BUILTIN_SLASH_COMMANDS` autocomplete build. Pi ships 24 built-in
commands; most are power-user/session-management noise for an opinionated, automated tool.
Under `VINCI_CODE=1` the `/` dropdown shows only a lean set (`VINCI_MENU`: login/logout/model/
new/compact/resume/reload/quit/hotkeys) plus the always-shown extension commands
(`/council`, `/review`). **Hidden commands still WORK if typed** — this only declutters the
menu. Edit `VINCI_MENU` to tweak.

```ts
const VINCI_MENU = new Set(["login","logout","model","new","compact","resume","reload","quit","hotkeys","help"]);
const slashCommands = BUILTIN_SLASH_COMMANDS
  .filter((c) => process.env.VINCI_CODE !== "1" || VINCI_MENU.has(c.name))
  .map(...);
```

## 6. Lean `/settings`

`settings-selector.ts` → `SettingsSelectorComponent`. Pi surfaces ~20 settings, almost all
pro-programmer plumbing (transport, HTTP timeout, steering/follow-up modes, telemetry,
project trust, double-escape, tree filter, hardware cursor, output padding, …). Vinci's users
aren't tuning transport protocols — Vinci handles it. Under `VINCI_CODE=1` we show only genuine
user **preferences** (`VINCI_SETTINGS`: theme, show-images); everything else is Vinci-managed
and keeps its default (still respected, just not surfaced).

**Thinking is on by default, not a toggle.** `vinci/bin/vinci` passes `--thinking high`, so
thinking-capable models (tela) reason by default (no-op on piccolo/bozza — `reasoning:false`)
— better decisions, per the automation thesis. The **orchestrator** will manage thinking (and
other knobs) dynamically per task and tell the user, rather than exposing hard toggles.

```ts
const VINCI_SETTINGS = new Set(["theme","show-images"]);
const shownItems = process.env.VINCI_CODE === "1" ? items.filter((it) => VINCI_SETTINGS.has(it.id)) : items;
new SettingsList(shownItems, …);
```

Fullscreen remains opt-in through `--tui-mode fullscreen` or `tuiMode` in settings. The
ported mode and copy-on-select settings appear only while running fullscreen; changing mode
persists it for the next start. Under `VINCI_CODE=1`, that change shows
`Takes effect next time you start Vinci`. The launcher-only `VINCI_COPY_ON_SELECT=0` override
is captured at startup, combined with the setting by the shared policy resolver, and shown as
a read-only `Off (VINCI_COPY_ON_SELECT=0)` row. Other environment values leave the setting in
charge. Vinci's fullscreen `app.message.copy` action copies only the active selection, including
when auto-copy is off; with nothing selected it does nothing. Plain Pi retains the ported
selection-preference/last-message behavior and ignores the Vinci environment override. The
Vinci-only help disclosure is marked beside the opt-in in `vinci/README.md`; device QA remains
NOT_RUN. The clipboard route and feedback shipped before these controls remain ungated.

Under `VINCI_CODE=1`, fullscreen LINE copies trim trailing spaces because the rendered string
contract does not distinguish fill padding from source spaces; word and character-drag copies
retain their exact selected spaces. Custom modals receive no mouse SGR unless their component
sets `acceptsMouseInput: true`. Built-in fullscreen selectors retain wheel navigation through
their configured selection keys. Plain Pi keeps the ported padding and mouse behavior.

The first automatic fullscreen selection copy shows the exact opt-in disclosure above the editor
for five seconds and persists `vinciCopyDisclosureShown` in global settings. Manual Ctrl+X,
regular mode and disabled automatic copying never trigger it. Typed `/copy` uses the clipboard
route to distinguish native, terminal and remote-only status under `VINCI_CODE=1`; plain Pi
retains its original status. The `/copy` hint and existing selection flash strings are unchanged.

## 7. Compaction that fits a small context window (auto-compact recovery)

`agent-session.ts` → `_runAutoCompaction()`. Pi's default `keepRecentTokens` is **20000** — tuned
for 128k-window models. Piccolo's window is only **32768**, so keeping 20k recent tokens + the
summary + system/tools + the output reservation can't fit: overflow recovery compacts, retries,
overflows *again*, and hard-errors with `context_length_exceeded` (what a user actually hit). Under
`VINCI_CODE=1` we scale `keepRecentTokens` to the model's real window so the post-compaction retry
fits. `min()` makes it a **no-op on large windows** (128k → `floor(0.3·128k)=39k` > the 20k default),
so bozza/tela are unaffected.

```ts
if (process.env.VINCI_CODE === "1" && this.model?.contextWindow) {
  settings.keepRecentTokens = Math.min(settings.keepRecentTokens, Math.floor(this.model.contextWindow * 0.3));
}
```

The *experience* around this (a calm reframe when compaction starts, a "caught up — here's what I
kept" resume when it finishes, and a proactive backstop before the limit) is additive in
`vinci/extensions/vinci-compact.ts` — no core edit.

## 8. Auto-continue after a threshold compaction

`agent-session.ts` → `_checkCompaction()` (flag) + `_runAgentPrompt()` (loop). When context crosses
the threshold, Pi compacts and **ends the turn**, waiting for the user to type "continue" — jarring
mid-task for a "just keep going" tool. Under `VINCI_CODE=1` we flag the threshold compaction and,
after the normal agent loop drains, auto-send a "continue" nudge.

**Safe by construction:** the loop only runs when `_vinciThresholdCompacted` was set this turn (else
it's a no-op → byte-identical to upstream behavior); it's bounded by a cap of 3 (can't loop); and
it's self-limiting — the flag only re-arms if the continue-turn is itself large enough to
threshold-compact (i.e. still doing heavy work), so it stops naturally when work winds down (a
done-task's short "continue" turn won't compact → flag stays false → loop exits after 1). Messages
persist via the agent's own event subscription, same as a typed "continue". **Kill switch:**
`VINCI_NO_AUTOCONTINUE=1`. Overflow-recovery compaction already auto-continues (`willRetry`); this
covers the threshold path.

```ts
// _checkCompaction, threshold branch:
if (process.env.VINCI_CODE === "1") this._vinciThresholdCompacted = true;
// _runAgentPrompt, after the normal `while (_handlePostAgentRun()) agent.continue()`:
if (process.env.VINCI_CODE === "1" && process.env.VINCI_NO_AUTOCONTINUE !== "1") {
  let autoContinues = 0;
  while (this._vinciThresholdCompacted && autoContinues < 3) {
    this._vinciThresholdCompacted = false; autoContinues++;
    await this.agent.prompt("continue");
    while (await this._handlePostAgentRun()) await this.agent.continue();
  }
}
```

**Length-cut variant (same block, same kill switch):** when the turn ends with `stopReason: "length"`
on a text answer (no tool calls — a cut mid-tool-call isn't resumable prose), auto-continue up to 3×
with a PRECISE resume nudge ("Continue EXACTLY where it stopped — don't repeat, don't call tools,
don't restate the plan"). A bare "continue" makes a small model re-run its habits instead of resuming
the text (observed live: three identical `todo` calls, then nothing). Observed cause of the cuts: the
gateway clamps some replies to exactly 256 output tokens (OPS_ASKS #4) — each continue buys another
budget until the answer completes. The `stopReason: "length"` notice in `assistant-message.ts` reads
"continuing the answer…" when this is armed, and falls back to "ask it to keep going" under
`VINCI_NO_AUTOCONTINUE=1`. Both auto-continue nudges (threshold + length) are sent as
`display: false` **custom messages** — the model reads them (`convertToLlm` maps custom → user) but
they never render in the transcript; the "continuing…" notice is the only visible seam.

**Approved-plan continuation (additive extension, same kill switch):** `vinci-todo.ts` closes the
other user-visible stop: a model emitting a progress paragraph while its live plan still has work.
On a tool-free `turn_end` in Auto mode, it queues a private follow-up before Pi settles, so the model
continues without the user typing "continue". A specific question, error, abort, completed plan, or
`VINCI_NO_AUTOCONTINUE=1` stops normally. No-progress recovery is capped at six; real plan progress
resets the cap. Independent-review recovery is separately bounded: one failed review may reopen the
last step for a repair pass; a second failed review freezes mutating tools until the next real user
input. This prevents the grader from becoming its own `done → reopen → rewrite → done` loop. The
headless UI suite covers automatic continuation, the intentional question stop, and this review
circuit breaker.

**Absolute turn budget (additive extension):** `vinci-loopbreak.ts` enforces separate per-turn ceilings
for actions (`TURN_CALL_CEILING`, counting non-navigation calls while exempting `ask_user`, up to
`MAX_INCOMPLETE_UPGRADE_ATTEMPTS` higher-class verification upgrades per verifier fingerprint, a
post-ceiling final verification proof, a fixation advisor/council call, and unattended local git
finalization) and read-only shell/search lookups (`READ_ONLY_NAVIGATION_CEILING`), and resets
per-turn counters and repeat maps on a new non-extension, non-streaming prompt or a qualifying idle
`continue` (`source === "interactive"` with no `streamingBehavior`, covering interactive `tui` and
print/JSON runs, while mid-stream steers, RPC continues, and active-turn extension continuations keep
their spent budget and repeat state; the one exception is the interactive terminal after a
`TURN_CALL_CEILING` or `READ_ONLY_NAVIGATION_CEILING` stop: a `continue` typed while the answer is still streaming is held until the
capped run settles and is then sent as one idle prompt, so it starts one fresh turn; intra-turn
successful mutations and changed results also clear repeat streaks). Helpful narration resets only the
consecutive read-only streak; it never refunds the per-turn ceilings. A talkative migration/rewrite
loop is still a loop and must terminate deterministically. The exploration recovery steer is emitted
once per streak: if the model ignores it and tries one more read, that blocked read cannot queue a
second post-answer turn and duplicate the final response.

**Plan-mode continuation (additive extension, same kill switch):** `vinci-plan.ts` owns the read-only
side of the same contract. A progress paragraph cannot end planning before `present_plan`; it queues
a private follow-up and keeps inspecting until the plan is presented or a specific material question,
error, abort, or bounded no-progress limit returns control. This works with or without a `todo` widget,
so users never have to type "continue" just to finish an audit.

**Verification gate (Phase 2, same block, separate kill switch `VINCI_NO_VERIFY=1`):** the
verification system's sticky, non-todo enforcement (see `vinci/docs/verification.md`). A 9B's
most dangerous move is announcing "done / all correct / up to date" on work it did **not** verify;
Phase 1 catches it only when a `todo` plan reaches all-done. Phase 2 catches it anywhere: after the
loop drains, if the turn settled on a **completion claim** (`looksLikeCompletionClaim`) with real
uncommitted changes, it runs the INDEPENDENT grader (`core/vinci-grader.ts` — the same untracked-aware
diff + skeptical prompt the `review_changes` tool uses) on the actual diff, and on a **"needs work"**
verdict injects the concrete findings as a `display: false` custom message and continues the turn so
the model must address them before it can finish. **Safe by construction:** only grades a *settled
text* claim (never a cut mid-tool-call or a `length` cut), only when a claim phrase is present AND
`gatherDiff` is non-empty (otherwise a no-op ≈ upstream), bounded to 2 re-prompts, and **fail-safe** —
any grader error or missing auth lets the turn end rather than blocking it. The grader primitives live
in core (`core/vinci-grader.ts`, re-exported from the package) so this gate and the
`vinci-review`/`vinci-todo` extensions all run **one** check. Set `VINCI_VERIFY_DEBUG=1` to print the
graded verdict to stderr (`[vinci-verify] completion claim graded → verdict=…`) when diagnosing the
gate. Verified live: a completion claim over a buggy `subtract` (returned `a+b`) graded `needs-work`,
the findings were injected, and the model made the real fix (`a-b`) before finishing.

Short referential approvals retain just enough prior conversation for that reviewer to understand
them. For example, `let's do 1 and 5` is graded with the preceding numbered recommendation and user
goal, while a standalone request stays compact. Assistant context is explicitly labeled as context,
not evidence, so the reviewer can reject an unsupported edit instead of inheriting its premise.

## 9. Brand + copy polish (from the UX audit)

Small, mostly env-gated edits so a non-programmer never sees raw "pi" or dev jargon:

- **`packages/coding-agent/package.json`** → `piConfig.name: "vinci"` (kept `configDir: ".pi"` so
  existing logins/sessions in `~/.pi/agent/` are untouched — `getAgentDir()` uses `configDir`, not
  the name). This flips `APP_NAME`→"vinci" and `APP_TITLE`→"vinci" everywhere the core prints them
  (the window title's "π", "Quit pi", etc.). Config, not code.
  **Trap:** it ALSO renames the derived env overrides — `ENV_AGENT_DIR` is now
  `VINCI_CODING_AGENT_DIR` and `ENV_SESSION_DIR` `VINCI_CODING_AGENT_SESSION_DIR`, while the default
  directory stays `~/.pi/agent`. Because the default is unchanged, any leftover `PI_CODING_AGENT_DIR`
  literal keeps *looking* right and only misbehaves once a user actually overrides the directory.
  Vinci-layer code must therefore call `getAgentDir()` (or read `ENV_AGENT_DIR`) from the package,
  never restate the name — see `vinci/test/agent-dir-env-integration.mjs`.
- **`auth-guidance.ts`** → under `VINCI_CODE=1`, managed and no-model messages keep the warm
  "You're not connected to Vinci yet. Type /login…" line. Missing credentials for an explicitly
  selected Anthropic API, OpenAI API, or Codex subscription instead name that provider and its
  supported setup route. Other providers get generic setup guidance without assuming an auth method.
  Plain Pi copy is unchanged.
- **`status-indicator.ts`** → the compaction spinner label reframes to "Tidying up our
  conversation…" (matches `vinci-compact.ts`) instead of "Context overflow detected, Auto-compacting"
  under `VINCI_CODE=1`.
- **`settings-selector.ts`** → `VINCI_SETTINGS` trimmed to `{"theme"}` (dropped the dead
  `show-images` knob — every Vinci model is text-only).

`vinci/bin/vinci` also `export PI_OFFLINE=1` — no pi.dev version check / npm-update nags / install
telemetry network calls (Vinci ships its own updates; off-brand for a ZDR product). Offline mode
always refuses fd/ripgrep downloads, including exported downloader calls and inherited helper/RPC
paths, even with `VINCI_TOOL_BOOTSTRAP=1`. Cached and PATH tools remain usable. Outside offline/QA
mode, pinned bootstrap remains available unless explicitly disabled. The installed shim honors
inherited offline intent and `--offline` before its automatic updater; the updater checks its own
network boundary too. Explicit runtime-service, login and provider actions retain their separate
policies; this is not a machine-wide firewall.

## 10. Structured search tools on by default + friendly model names

- **`agent-session.ts`** → the default active built-in tools become
  `[read, bash, edit, write, grep, find, ls]` under `VINCI_CODE=1` (upstream is the first four). A
  4B model navigates a codebase far better with real grep/find/ls than by shelling out through bash,
  and `vinci-render.ts` already wraps them with friendly headers. Only the ACTIVE built-in set —
  extension tools are unaffected (and `--tools`, an allowlist, still overrides). NOTE: do **not** use
  `--tools read,bash,…` to achieve this — that allowlist also disables the Vinci extension tools.
- **`footer.ts`** + **`model-selector.ts`** → show the model's friendly `name` ("Vinci Piccolo (4B)")
  instead of the raw id ("vinci-piccolo"), and (VINCI_CODE) drop the always-"[vinci]" provider badge
  in the `/model` list. Footer empty state reads "connecting…".

## 11. Free `shift+tab` for the Auto/Plan mode cycle

`keybindings.ts` → `app.thinking.cycle`. Shift+Tab is the expected key for cycling agent modes
(auto/plan), but Pi binds it to "cycle thinking level". Vinci **auto-manages thinking** (on by
default, orchestrator-managed — no user toggle), so that binding is dead weight for us. Under
`VINCI_CODE=1` we unbind it (`defaultKeys: []`) so the `vinci-plan.ts` extension's
`registerShortcut("shift+tab", …)` can claim it without a "conflicts with built-in shortcut,
skipping" rejection. The Auto⇄Plan cycle itself is a **pure extension** (`vinci-plan.ts`) — this
one-line patch just frees the key.

```ts
defaultKeys: process.env.VINCI_CODE === "1" ? [] : "shift+tab",
```

## 12. Friendly errors — don't show raw provider JSON (overflow, 429, 5xx, network, auth)

`modes/interactive/components/assistant-message.ts`. Raw provider error JSON (`context_length_exceeded:
400: {…}`, `429: {…rate_limit…}`, a socket error) alarms a non-programmer for nothing. Under
`VINCI_CODE=1` we soften the KNOWN categories to a calm human line; a truly unknown error still shows
raw so real problems surface (and stay debuggable).

- **Context overflow** → `vinciCalmsOverflow` (canonical `isContextOverflow` — the same condition the
  #7/#8 auto-recovery keys on — plus our gateway's underscore form / aborted-mid-overflow). Recoverable,
  so a muted "Context filled up — condensing…". 
- **Transient / connection / auth** → `vinciFriendlyError` maps 429·rate-limit·"server busy" →
  "servers are busy, try again" (muted); 5xx·timeout·ECONNRESET·"fetch failed" → "couldn't reach its
  servers, check your connection" (muted); 401/403·invalid-key·"not signed in" → "Run /login vinci"
  (warning). Pi already retries 429s/5xx with backoff (`ai/utils/retry.ts`); this only softens what the
  user sees once retries are exhausted. Returns null for anything unrecognized → the raw error still shows.

```ts
if (vinciCalmsOverflow(message)) { …muted overflow line… }
else if (message.stopReason === "error") {
  const friendly = vinciFriendlyError(message.errorMessage);   // {text, tone} | null
  friendly ? addChild(theme.fg(friendly.tone, friendly.text)) : addChild(theme.fg("error", `Error: ${raw}`));
}
```

## 13. Display-only secret masking (café / screen-share safety)

The masker itself is a **new file** (`packages/coding-agent/src/core/vinci-mask-secrets.ts`) — no
conflict. But it has to be *called* on every render surface that can paint a `.env` / config value,
so a handful of upstream render paths get a one-line `[vinci]` call under `VINCI_CODE`:
`tools/write.ts` (write preview), `components/diff.ts` (edit diff), `tools/bash.ts` (command output),
`components/assistant-message.ts` (`vinciMaskOut` on prose/thinking), and `modes/print-mode.ts`
(`-p` text **and** `--mode json`). `src/index.ts` re-exports `vinciMaskEnabled`/`vinciMaskSecrets` so
the `vinci-render` extension can mask expanded (ctrl+o) tool output. **Display-only in all cases** —
the value written to disk and the value the model sees are never masked, so edits still land
byte-for-byte and the model can still match the real key. Kill switch: unset `VINCI_CODE`.

The receipt masks its closing line without loading the whole package through the light entry point
`src/vinci-mask.ts` (CLI-119). Package exports, the extension loader’s virtual modules and aliases,
and Vitest all resolve `@earendil-works/pi-coding-agent/vinci-mask` to this entry point.

Streamed output (`--mode json` and `--mode rpc`) goes through the new file
`core/vinci-stream-mask.ts`: each text and thinking block of a streaming assistant message is held
whole (its deltas are written empty) and released once, at the block's end or the end of its
message when it ended normally (`done` / `message_end`, which carry the final text), as one delta carrying the whole body, normalised (terminal control strings and sequences
stripped with `vinciStripControlText` in `utils/ansi.ts`, the same function the assistant error view
uses, carriage returns removed) and masked, before the end event. With masking on, a block cut by an error,
an abort or the length limit keeps its complete lines (masked) and ends with a placeholder for the unfinished
part: the lines the existing hold-back (`HoldScanner`) releases as complete, masked as one body, up to the line
where an open angle value starts (`vinciOpenAngleLine`, the mask's own rule widened to any name, with an uncapped
backward whitespace walk across line breaks and a whitespace-only prefix held too) or an assignment value later
text could extend starts (`vinciOpenValueLine`: an environment lookup not yet closed, or a value a chained call
could follow, or a `<` value with no closing `>` in the head; the mask's own patterns, without its exceptions),
and back over trailing lines a later END marker or
encoded line could claim (`vinciCutHeadEnd`), then the placeholder (the unfinished last line, an open key block,
an open `${`, an open angle value, an open assignment value, such trailing lines). A block cut before its end any other way (`agent_end`, a new
assistant message, a rebind or an exit path) goes out once as the placeholder, never as the mask of its text so
far. The final events (`error`, `message_end`, `turn_end`, `agent_end`) show a cut block exactly as the stream
wrote it. RPC transcript responses (`get_messages`, `get_entries`, `get_tree`) and `get_last_assistant_text` compute their view from the message alone: in a message that ended aborted, with an error or at its length limit, every text or thinking block from the earlier of its last text block and its last thinking block on is shown in the cut form (complete lines masked, then the placeholder), even when the stream carried it whole; in any other message each block's whole masked text. The cut form is written by the json and RPC writers only; the session keeps the message as received. Tool output is held the same way: a
`tool_execution_update` carries an empty partial result, and the output, joined as the view joins it
and masked, goes out at `tool_execution_end`. The latest partial result of each tool call is kept and
written once more, as one `tool_execution_update` before the tool's end when the end result does not
carry all of it (supersession compares the whole payload, normalised and masked: its text within the end's
text, each other content part among the end's, each other field equal unless it carries nothing), or on
the run's end, a new assistant message, a rebind or an exit path when the tool never ends; it never reached
its end, so its text is the placeholder and its details are empty. A held body (a text or thinking block, a
call's argument text, a partial result) is held for at most `VINCI_STREAM_HOLD_MAX_BYTES` (1 MiB) and
`VINCI_STREAM_HOLD_DEADLINE_MS` (10 minutes) from its first held byte. The byte bound counts the UTF-8 bytes
retained for the body (a block's text, a call's argument text, a partial result's whole kept event with its
details and control bytes); the deadline has no timer: it is checked on every event; a silent stream holds
until the next event or the end. At either bound the body is written at once as the placeholder, never a
prefix (a call is then shown as interrupted), and nothing more of it is held or written while it streams; no
raw body is kept after the bound (only the placeholder and ids). Retained streaming snapshots use an allowlist of
routing, usage and error fields and shown block bodies. Each held block counts its own text, signatures and unknown
fields; a call counts its argument text and its own unknown fields. Message-level unknown fields count toward each
held block and call. Released bodies are not metered again, and a body's bound cuts only that body. Signatures and
unknown fields are excluded from retained snapshots; a bounded body's entry keeps its placeholder and routing
fields. Final provider events and session entries supply signatures from their own messages, through the
output mask. Masking consistency for streamed tool arguments: the
argument text of every tool call is held for the whole call. A built-in call's (the tools whose
arguments the view masks) end releases one delta, the masked JSON of the parsed arguments, and any
other end releases the masked JSON of the text when it parses, else only the placeholder; a call of any
other tool releases one delta at its end too, the masked JSON of its held text when that text parses
(each value masked under its property name), else only the placeholder. A call whose name has
not arrived is held the same way, and a call that ends nameless is released masked. A tool-name synonym of a built-in tool (folded onto the tool by `agent-loop.ts` only
when the stream ends) is treated as that tool from the moment the name is known, through the
`vinciCanonicalToolName` lookup exported beside the synonym table, whatever tools the turn has; tool
execution events and tool results under such a name are masked the same way. A call released without its `toolcall_end` is interrupted: in its final events
(`message_end`, `turn_end`, `agent_end`) and in the transcript responses, a string value of its
arguments is kept (and masked whole by the writer) only when its partial argument text closes it and the
hold-back would release all of it; every other value is the placeholder, whole, with no prefix kept; any
partial argument text it still carries there is the placeholder. A call whose partial argument text is not complete JSON (a transcript the stream never saw)
is shown the same way. In RPC, every built-in call of a message that ended aborted or with an error is
shown the same way in its final events and transcript responses, including calls that completed; so is
every built-in call of a message cut at its length limit. A tool-call event whose content index names no tool-call block is taken to
be about the call with its id, else the last call the view masks that still carries streaming argument
text, else the last call the view masks, else the last call still carrying streaming text, else the last
tool call: an unidentified call's text is held whenever any call in the message is one the view masks. Once
any tool event of a message names no call (no usable content index and no id), every tool call of that
message is held from then on: no argument text is released, each call shows no arguments and empty partial
text, and its final events show it as interrupted. A built-in call with no state of its own shows no
arguments and empty partial text while the message streams, and its final events show it as interrupted. A completed call of any tool that still carries partial
argument text (in its `toolcall_end` call, a final event or a transcript response) carries the masked
JSON of its arguments there (a call of a tool the view does not mask whose text does not parse carries the
placeholder); an empty text or the placeholder is kept as given. A block end,
`message_end`, `agent_end`, a new assistant `message_start`, a rebind and the exit paths flush what is
held. Everything both writers put out goes through `vinciMaskStreamJson`: every string normalised,
then masked (keys, numbers and structure unchanged, as JSON.stringify writes them: function-valued
properties are dropped, String, Number and Boolean objects of any realm are written as their values,
recognised by their internal brand and read with the prototype's `valueOf` (an own override is not called), and an own
`__proto__` key is kept); a `thinkingSignature` / `textSignature` string that is the JSON of an object or
array (a provider's replay item) is masked decoded and written as its JSON (a reasoning item's summary,
else content, texts masked joined with blank lines as the provider joins them into the thinking block,
replaced by the masked joined body where masking each part alone differs), and kept byte-identical when
masking and normalisation change nothing (compact provider JSON with no secret). In RPC that covers the events, every command
response (including the `get_messages`, `get_last_assistant_text`, `get_entries` and `get_tree`
responses, with ids, parent ids, timestamps and the tree's shape unchanged), extension UI requests and
errors: user messages, user shell commands, the `bash` command response, compaction and branch
summaries and extension entries are masked too. With `VINCI_CODE` unset both
streams and all responses are byte-identical to upstream.

Malformed completed tool calls are the diagnostic exception: `agent-session.ts` masks their
`argumentsError` before emitting or persisting it, also masking the validation error returned to
the model. Valid tool arguments remain unchanged for execution and persistence.

Plain / screen-reader interactive mode (`modes/vinci-plain-mode.ts`) streams assistant text
incrementally via `VinciPlainStreamHold` and `vinciScreenReaderLineMayChange` in
`core/vinci-stream-mask.ts` (#209): ordinary unpunctuated markdown headings, bullets, and code
lines release promptly without waiting for end-of-answer, while open `BEGIN`/`END` blocks,
open `${...}` / `<...>` / secret-assignment constructs, trailing secret key/scheme lines, and
encoded-looking (base64/base64url/hex) runs stay held until closed and masked.

## 14. Auto-resume the recent session on interactive relaunch

`main.ts` → the session-resolution path. Under `VINCI_CODE=1`, a *genuinely interactive* relaunch
(real TTY, no `-p`/`--mode`/`--no-session`/`--session`) reopens the project's most recent session if
it's recent + substantial (`vinciWorthResuming`: <14d, >800 bytes) instead of starting cold — so a
non-programmer's work carries over without them learning `--continue`. It opens the exact validated
session (not `continueRecent`'s unfiltered pick) and sets `VINCI_RESUMED` so `vinci-render` can show a
one-line "picked up where you left off". Opt out: `VINCI_NO_RESUME=1`. The friendlier **resume picker**
itself (time-first rows, calm header) is the `[vinci]` block in `components/session-selector.ts`.

## 15. Failed tool results are visibly errors on the completions wire

`packages/ai/src/api/openai-completions.ts` → the `toolResult` serialization. Pi's internal
`ToolResultMessage` carries `isError: boolean`, and Anthropic's API sends it as `is_error: true` —
but the OpenAI-completions API (what the Vinci gateway speaks) has **no error field on tool
messages**, and Pi dropped the flag entirely: a failed edit, an invalid call, or a loop-breaker
`{block}` arrived as a normal-looking `role:"tool"` message. A small model can't tell that call
FAILED — observed live (bozza, 2026-07-09): the loop-breaker "blocked" a `read` 12+ times and the
model re-issued it every time, because each block *looked like a read that returned one line of
prose*. Under `VINCI_CODE=1` we prefix error results so failure is unmissable:

```ts
if (process.env.VINCI_CODE === "1" && toolMsg.isError) {
  toolResultText = `ERROR — this tool call FAILED. Do not repeat it unchanged.\n${toolResultText}`;
}
```

Display is unaffected (the TUI renders from the internal message, not the wire form). This is the
biggest single lever against tool-call doom-loops: every retry-forever spiral we've observed began
with the model treating a failure as a success.

## 16. Drop the blanket "Be concise" system-prompt guideline

`packages/coding-agent/src/core/system-prompt.ts` → the always-on guidelines. Pi's ENTIRE default
guidance on how to talk to the user is one line — `"Be concise in your responses"` — written for
developers who read the tool stream themselves. Vinci's character pack asks for the opposite
(narrate every step in plain language for non-programmers), and on a 4–9B model two conflicting
instructions means the wrong one wins half the time. Under `VINCI_CODE=1` the "Be concise" line is
dropped; the Vinci pack owns the voice (it still asks for short LINES — narration ≠ rambling).

```ts
if (process.env.VINCI_CODE !== "1") addGuideline("Be concise in your responses");
```

## 17. Tight tool-block spacing (pairs with the box-less theme)

`components/tool-execution.ts` → the constructor. Every tool block starts with a `Spacer(1)` and
wraps its content in a `Box(1, 1, bg)` — 1 line of vertical padding top AND bottom. With the
colored background panels that padding read as part of the panel; once Vinci's theme dropped the
panels (`tool*Bg: ""`), it became ~4 blank lines of dead air between consecutive tool rows (leading
spacer + bottom padding + chat spacer + next top padding). Under `VINCI_CODE=1` the leading spacer
is skipped and `paddingY` is 0 — the chat container's own spacer keeps exactly one line between
blocks. Upstream look is untouched when the env is unset. Additionally, no `bgFn` is attached to
the tool shells at all under `VINCI_CODE` — the `tool*Bg` tokens are repurposed by §18.

## 18. Diff row tints — color exactly what changed (GitHub-style)

`components/diff.ts`. With the tool panels gone (§17 + the theme), diffs were foreground-only:
red/green text, easy to skim past. Users want changed lines to be unmissable — a visible background
tint on added/removed rows, like GitHub / Claude Code. The theme schema is a closed set (no custom
tokens), so Vinci's themes **repurpose the freed panel tokens**: `toolSuccessBg` = diff-added row
tint, `toolErrorBg` = diff-removed row tint (`toolPendingBg` stays empty). §17 guarantees no panel
paints them anymore. Under `VINCI_CODE=1`, `diff.ts` wraps added/removed rows in those backgrounds;
context lines stay plain — so the ONLY background color on screen is on lines that actually changed.

```ts
function vinciDiffRow(kind: "added" | "removed", row: string): string {
  if (process.env.VINCI_CODE !== "1") return row;
  return theme.bg(kind === "added" ? "toolSuccessBg" : "toolErrorBg", row);
}
```

## 19. De-groove the model's context view (the "sees the issue, does it anyway" fix)

`core/sdk.ts` (one `[vinci]` line) + the new additive file `core/vinci-degroove.ts`. A model
continues its context — it doesn't act on its narration. Observed live: bozza wrote "I keep
forgetting the edits array. Let me do this properly:" and then re-sent the identical broken call,
nine times — because the context held six examples of the wrong call and zero of the right one, and
a small model imitates context far more strongly than it follows instructions. The fix is
subtractive: consecutive identical no-progress rounds — FAILED (the invalid-edit loop) and
SUCCESSFUL-but-identical (the todo loop) — are collapsed in the LLM-VISIBLE view only: first round
kept, repeats replaced by a hidden "you repeated this N times, the repeats were removed, do
something different" note at the generation point. Runs on every request, so a RESUMED session's
history is cleaned identically — old loops never re-poison a fresh start. Call args and assistant
text must match exactly; result text is digit-normalized so the loop-breaker's own attempt counters
can't camouflage a groove. Display, session files, and /undo see the raw messages; compaction
summaries flow through the same path. Collapses only ≥3 repeats; everything else byte-identical.

## 20. Repair double-encoded tool arguments before validation

`agent/src/agent-loop.ts` (one `[vinci]` call) + the new additive file `agent/src/vinci-coerce.ts`.
Observed live: bozza composed a COMPLETE, correct multi-part edit — thousands of tokens, every
oldText/newText present — but the `edits` array arrived as a JSON *string*
(`"edits": "\n[{\"oldText\": …"`), so a perfectly good call failed validation on a wrapper
technicality and the model spiraled on the failure. Whether the double-encoding is the model's or
the serving tool-parser's, the harness repairs it mechanically: when the tool schema expects an
array/object but a JSON-parseable string of that exact shape arrived, parse it; likewise
stringified elements of object-arrays. Schema-aware, so legitimate string args (a JSON document in
`write.content`) are never touched. No-op unless `VINCI_CODE=1`.

## 21. Per-tool-result context budget (read / grep / find)

`core/tools/vinci-result-budget.ts` (new) + `read.ts` / `grep.ts` / `find.ts`. Upstream truncates
tool output at a generous **2000 lines / 50KB** — but a single 50KB result is ~13k tokens, so a few
verbose `read`/`grep`/`find` results dominate a 9B's ~64k operating window and trigger the
compaction/thrash the loop-breaker fights (GAP_ANALYSIS #53). Under `VINCI_CODE=1` we pass a tighter
budget (**1200 lines / 24KB**, env-tunable via `VINCI_RESULT_MAX_LINES` / `VINCI_RESULT_MAX_BYTES`)
into each tool's existing `truncateHead` call — same machinery, smaller cap, so no ONE result floods
the context. `read`'s truncation footer also stops pushing pure offset-paging ("Use offset=N to
continue") and adds "or grep this file for what you need" — blind chunk-paging is a classic
small-model loop; searching a big file is the right move. The vast majority of real source files fit
under 24KB and come back whole; only the pathological dumps get trimmed. **No-op unless `VINCI_CODE=1`;
kill switch `VINCI_NO_RESULT_BUDGET=1`** (falls back to upstream 2000/50KB).

## 22. Deterministic interactive-UI test seam

`modes/interactive/interactive-mode.ts` accepts an optional `Terminal` and an optional switch for
process signal ownership. Normal callers pass neither, so Pi still creates `ProcessTerminal` and
registers the same handlers. Vinci's offline UI suite injects the existing xterm-backed virtual
terminal and owns test-process errors itself. This is the only core seam required by the scenario
harness; the harness, snapshots, and identity contract remain additive under `vinci/test/`.

## 23. Private blocked-tool guidance

Extension `tool_call` hooks sometimes block an action for a model-only reason, such as loop recovery
or Plan-mode control. The agent still needs that reason to choose a better next action, but rendering
it exposed system guidance in the user transcript. Under `VINCI_CODE=1`, `agent-loop.ts` adds a
`vinciBlocked` detail marker to blocked results. `tool-execution.ts` recognizes that marker and
renders “Vinci paused this action before it ran” while leaving the real result unchanged for the
model and session. A low-level agent test covers the marker and a component test covers display
sanitization.

## 24. Actionable atomic-edit failure diagnostics

`core/tools/edit-diff.ts` + one prompt guideline in `edit.ts`. The edit tool is deliberately atomic:
if one replacement misses, none apply. That protects files, but the old error only named the first
missing index and told the model to match whitespace. Live Execa evidence showed the real failure was
different: `edits[0]` correctly targeted `handle.js`, while later entries had been copied from an
imported sibling file. The 9B interpreted the generic error as whitespace trouble and repeated the
same multi-file call until the loop breaker stopped it.

Under the `[vinci]` patch, a not-found error now reports which entries matched, which did not, states
that no changes applied, reminds the model that one call can modify only one path, and includes at
most five nearby current-file lines selected by shared identifiers. Matching remains strict and
atomic—there is no automatic fuzzy write or partial application. The extra evidence only helps the
model form a smaller, source-local retry.

## 25. Post-login ecosystem pointer

`modes/interactive/interactive-mode.ts` → `completeProviderAuthentication()`. Upstream closes a
successful login with `Credentials saved to <path>` — a file path a non-programmer never needs and
can't act on. Under `VINCI_CODE=1` that tail becomes a short pointer at the rest of the ecosystem:
"You're connected. Vinci is also on the web and your phone — type /help for links." The
`Logged in to Vinci` / selected-model part is unchanged, and `/help` (the additive
`vinci/extensions/vinci-help.ts` extension) carries the actual URLs, so this patch stays one string.

```ts
const credentialsTail =
  process.env.VINCI_CODE === "1"
    ? "You're connected. Vinci is also on the web and your phone — type /help for links."
    : `Credentials saved to ${getAuthPath()}`;
```

## 26. Reject malformed output modes before inference

`cli/args.ts` validates the documented `--mode <value>` form under `VINCI_CODE=1`. Invalid,
empty, and missing values produce an error listing `text, json, rpc`; the existing diagnostics
path exits 1 before loading extensions or starting a provider. A following flag or attachment
is not consumed as the missing value, and a later valid mode does not clear an earlier error.
Plain Pi retains its existing parser behavior. This is not a general flag-validation change:
other flags, extension flags, and unsupported built-in equals syntax are unchanged.

Regressions: `packages/coding-agent/test/args.test.ts` covers parsing;
`packages/coding-agent/test/vinci-cli-mode.test.ts` launches the offline-built executable with
an isolated HOME and local faux provider. It covers piped input, Linux TTY errors, zero extension
or provider calls on malformed modes, valid text/JSON output, and an RPC state query.

## 27. Everyday shortcuts and readable thinking

- **`modes/interactive/interactive-mode.ts`** → under `VINCI_CODE=1`, `/hotkeys` starts with a
  five-row BASICS table (Send, New line, Stop, Show/hide thinking, Exit on an empty editor), then
  an Advanced heading and the existing full table. All key labels use the effective keybinding
  configuration. The upstream table is unchanged.
- **`modes/interactive/components/content-overlay.ts`** → Vinci puts the close instruction on
  its own wrapping footer line and subtracts the footer's rendered height from the scrollable
  body. This keeps the instruction complete at narrow widths without hiding the bottom border.
  At short heights Vinci removes the two blank spacer rows before allocating body space, and
  permits an empty body when necessary to preserve the footer. At eight rows the close line,
  one body row, and both borders fit inside the six-row overlay limit.
  Upstream keeps its single truncated footer.
- **`modes/interactive/components/assistant-message.ts`** → expanded thinking uses the normal
  `muted` foreground in Vinci, retaining italics and adding no dim style. Upstream still uses
  `thinkingText`; collapsed labels are unchanged. No shared theme changes are required.

Regressions: `test/vinci-hotkeys.test.ts`, `test/content-overlay.test.ts`, and
`test/vinci-thinking-style.test.ts` in `packages/coding-agent`. The additive help foreground and
single pairing-progress line are covered by `vinci/test/help-command.mjs` and
`vinci/test/pairing-progress.mjs`. A sign-in that survives a server error or a dropped connection, and
the confirmation of the new key, are covered by `vinci/test/pairing-recovery.mjs` (OPS-164).

---

Everything else (theme, welcome header, provider + device-login, character/behavior pack, tool
rendering, compaction UX, memory, web search, Auto/Plan mode) is additive in `vinci/` — no core edits.
