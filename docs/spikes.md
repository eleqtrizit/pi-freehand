# Spike findings (pi 1.8.0 runtime, verified 2026-12-09)

Sources read: `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js`,
`core/extensions/runner.js`, `modes/interactive/interactive-mode.js`,
`examples/extensions/custom-compaction.ts`, `docs/compaction.md`.

## (a) Overflow preparation references the non-overflowed session point

VERIFIED in `agent-session.js` `_checkCompaction()`:

1. On a retryable context overflow, pi calls `_omitRecoveryAttempt(assistantMessage)`
   (line ~919). This appends `context_edit` entries with `replacement: null` for the
   failed assistant message and its tool results, then refreshes the finalized context.
   The failed attempt stays stored on disk but becomes context-invisible.
2. `_runAutoCompaction("overflow", willRetry=true)` then computes
   `prepareCompaction(this.sessionManager.getBranch(), settings)` and emits
   `session_before_compact` with `reason: "overflow"`, `willRetry: true`.
   Per `compaction.js` and docs/compaction.md, omitted entries do not affect cut
   selection, summaries, checkpoints, or token estimates. The hook's `preparation`
   therefore describes the pre-overflow context only.
3. On compaction success, pi sets `_failedResponse` and retries the aborted turn as a
   fresh run on the compacted base.

Consequence: pi's built-in overflow recovery already implements "back up to the last
non-overflowed point, compact there, append the interrupted work back". The extension
only needs to supply the summary through the hook. No backup/restore machinery of our
own is required.

## (b) `ctx.compact()` from inside a tool aborts the run

VERIFIED: `ctx.compact()` (`runner.js` ~697) calls `runner.compactFn(options)`, which
`agent-session.js` (`_bindExtensionCore`) binds to `session.compact()`. `AgentSession.compact()`
begins with `await this.abort()`, which aborts the current agent operation. A tool
calling `ctx.compact()` from `execute()` would abort its own in-flight turn and tool
batch.

Consequence: the `compact` tool must defer. Design:

- `execute()` sets a pending flag and returns immediately with a "scheduled" note.
- The extension's `agent_settled` handler (agent idle; `ctx.isIdle()` is true) sees the
  flag and calls `ctx.compact()`. Compaction is manual-style: never retries the turn.
- `onComplete` queues a short status custom message (no compaction prompt content) with
  `triggerTurn: true` so the model can continue.

## Side-call recipe for the hook

From `examples/extensions/custom-compaction.ts` and `core/model-runtime.js`: convert with
`serializeConversation(convertToLlm(messages))`, then call
`ctx.modelRegistry.streamSimple(model, { messages }, { signal, cacheRetention: "none", sessionId: uuidv7() }).result()`.
Using `streamSimple(...).result()` instead of `complete(...)` ensures virtual models route properly
(`core/model-runtime.js` only checks `isVirtualModel()` in `streamSimple`/`completeSimple`). Side calls never enter session history.

Also verified in `core/model-runtime.js` and `core/compaction/compaction.js`: `streamSimple(...).result()`
resolves (rather than rejecting) with `stopReason: "error"`, `"aborted"`, or `"length"` on stream/auth failures
or token-cap truncation. Both side calls must inspect `stopReason` and reject `error`, `length`, and `toolCall`
responses so partial text is never persisted as a compaction checkpoint, and must combine `usage` across both calls.

Window-safety on overflow: the full live context (summarized span + kept tail) already
overflowed the window, so side call A must contain only `preparation.messagesToSummarize`

- `turnPrefixMessages` + `previousSummary`. The kept tail stays in the model's live
  context; adding it to the side call could overflow it.

## Manual-path mismatch to remember

`_runAutoCompaction` emits `customInstructions: undefined` to the hook, so
`/compact [instructions]` and our hook cannot forward instructions into pi's default
summarizer. Both side calls (prompt-authoring and summarizing) are ours; the hook
returns the finished summary, so nothing more is needed from pi's default path.

## (c) Print-mode exit races fire-and-forget compaction — found live, fixed

Observed in the phase 4 proof run: `ctx.compact()` returns immediately
(`runner.compactFn`), and printer modes exit as soon as the prompt loop finishes,
so a fired-and-forgotten compaction died mid-flight with no trace. Fix: the
`agent_settled` handler wraps the `onComplete`/`onError` callbacks in a promise
and awaits it; `_emitAgentSettled` awaits extension handlers, so the settle (and
process exit) waits for the compaction. Interactive mode gains the same guarantee.

Also confirmed live (json mode): `session.compact()` throws
"Nothing to compact (session too small)" when the whole session fits inside
`keepRecentTokens`; and project `.pi/settings.json` only applies with `--approve`
(trusted project), which the proof run needs.

## (d) Additional pi 1.8.0 runtime contracts verified in source

- `core/system-prompt.js`: when `customPrompt` (`SYSTEM.md`) is set, `buildRules()` is skipped and `promptGuidelines`/`toolGuidelines` are ignored, so pi-freehand writes its bullets to `sections["pi-freehand"]` instead.
- `core/tools/renderers/bash.js`: TUI truncation-footer deduplication checks `output.endsWith("]")` and `output.lastIndexOf("\n\n[")` containing `fullOutputPath ?? fullOutputError`. Inserting the status line before a trailing truncation footer keeps deduplication working.
- `core/extensions/runner.js`: a `tool_result` handler that returns `content` without `structuredContent` causes pi to delete `structuredContent`. Handlers modifying `content` must forward `event.structuredContent`.
- `core/agent-session.js`: `_emitAgentSettled()` passes `{ type: "agent_settled", aborted }`; `/new`, `/resume`, `/fork`, and Escape abort runs with `aborted: true`.
- `core/system-prompt.js:101`: pi currently hardcodes `const readers = ["read", "bash"]` when deciding whether to include `<skills>`. On Windows, disabling both `read` and `bash` while activating `powershell` causes pi to omit `<skills>` (pi runtime limitation).
- `core/agent-session.js:620`: `prepareNextTurnWithContext` merges `toolGuidelines` as `{ ..._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines }`. Suppressing built-in tool guidelines requires assigning `[]` instead of `delete`, otherwise turn 2+ resurrects base entries (such as bash's `PI_*` rule) and injects a mid-conversation `<rules>` patch.
- `core/system-prompt.js:31-66`: `buildRules()` always emits pi's hardcoded shell-fallback and closing bullets around `toolGuidelines` and `promptGuidelines`; mutating `promptGuidelines` and setting built-in `toolGuidelines` entries to `[]` keeps other extensions' and dynamic tools' guidelines working cleanly.
- `core/agent-session.js:3147-3171`: `AgentSession.reload()` emits `session_shutdown` (`reason: "reload"`) before snapshotting `getActiveToolNames()` for the rebuilt runtime. Restoring modified tools on `session_shutdown` (`reason: "reload"`) keeps `/reload` from carrying a stripped active set forward.
- `core/agent-session.js:3536-3545`: `navigateTree()` calls `_restoreToolsFromTranscript()` and emits `session_tree` without emitting `session_start`. Tool policy must re-sync on `session_tree`.
- `core/extensions/loader.js:492-519`: `loadExtensionModule` caches loaded extension modules across `/new`, `/resume`, and `/fork` within the same reload generation, so enablement state must live per extension instance rather than at module scope.
- `core/agent-session.js:1537-1557`: `_handlePostAgentRun()` runs auto-compaction (`session_compact`) before `_emitAgentSettled()`. Deferred `compact` tool requests must clear on `session_compact` to avoid a redundant `Already compacted` call.
- `core/agent-session.js:2398-2431`: manual `AgentSession.compact()` has no `signal.aborted` check between `session_before_compact` returning `undefined` and calling `_runDefaultCompaction()`. Aborted hooks must return `{ cancel: true }` to short-circuit cleanly.
- `core/agent-session.js:1598-1610, 1995-1997`: `deliverAs: "nextTurn"` pushes messages into `_pendingNextTurnMessages`, which persists across mid-session disable, manual `/compact`, `/tree`, and `/reload`. Returning `{ message }` from `before_agent_start` injects the same custom message at the same position in `_prepareRun()` while allowing lazy gating and fresh `ctx.getContextUsage()`/`estimatedCostUsd` evaluation.
- `core/agent-session.js:1385-1395` & `core/extensions/runner.js:1145-1156`: pi core leaves `_baseSystemPromptOptions.promptGuidelines` empty and shares the mutable `systemPromptOptions` across extensions. Appending via `promptGuidelines.push(...)` preserves guidelines added by earlier extensions.
- `core/agent-session.js:2456-2486, 2971-2982`: `AgentSession.compact()` resolves idle wait before calling `onComplete`/`onError`; if session teardown invalidates the extension runner, `pi.sendMessage`/`ctx.ui` throw via `assertActive()`. `finish()` in `src/compact-tool.ts` must resolve in `finally` and guard callbacks.
- `utils/shell.js:48-56, 175`: on Windows, `statSync` fails on runnable Store App Execution Aliases (`nodejs/node#36790`), so Windows CLI checks use `accessSync(F_OK)` and reject directories via `statSync`; PowerShell runs one-shot `-Command` invocations, so `Start-Job` terminates on command exit (detached jobs require `Start-Process`).
- `extensions/codemode/index.js:17-31` & `core/agent-session.js:3023-3039`: `builtin:codemode` registers `codemode` with `defaultActive: false` and `exposure: "model-only"`. `pi.getAllTools()` returns only allowed tools (already filtered by `--tools` and `--exclude-tools`), so `pi.setActiveTools()` activates `codemode` cleanly when present and leaves it alone when excluded or unregistered. `codemode` is outside `BUILT_IN_MANAGED_TOOLS`, so its built-in prompt guideline survives `before_agent_start`.
- `core/settings-manager.js:238-240, 425-429`: pi reads project `<cwd>/.pi/settings.json` only when `projectTrusted` is `true` (exposed to extensions via `ctx.isProjectTrusted()`). Gating folder-settings reads on `ctx.isProjectTrusted()` aligns pi-freehand with pi's trust model.
