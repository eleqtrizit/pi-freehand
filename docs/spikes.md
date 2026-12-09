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

VERIFIED: `ctx.compact()` (`runner.js` ~697) forwards to the host context
(`interactive-mode.js` ~1924), which calls `session.compact()`. `AgentSession.compact()`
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

From `examples/extensions/custom-compaction.ts`: convert with
`serializeConversation(convertToLlm(messages))`, then call
`ctx.modelRegistry.complete(model, { messages }, { maxTokens, signal, cacheRetention:
"none", sessionId: uuidv7() })`. Side calls never enter session history.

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
