# Architectural Decisions

Append-only log of non-obvious decisions made in this codebase. Read this file when unsure why something is implemented a certain way. Do not use it as a work log or changelog.

When reversing a decision, mark the old entry `superseded by YYYY-MM-DD` instead of deleting it.

## 2026-12-09: The compaction prompt is model-authored and never stored

- **Status:** active
- **Decision:** Every compaction (compact tool, `/compact`, threshold, overflow recovery) goes through two throwaway side calls in `src/compaction.ts`: the model writes the summarizer instructions from its own history, then the instructions run over that history to produce the summary. The hook returns only the summary.
- **Why:** The Freehand premise is that the model decides what to remember, and storage of the prompt would leak it permanently into the model's future context.
- **Rejected:** Taking the prompt as a compact-tool argument (tool arguments are persisted in session history). Reusing pi's default summarizer with `customInstructions` (the automatic-compaction path emits `customInstructions: undefined` to the hook, and the instructions would only land as an "Additional focus" appendix to pi's canned prompt).

## 2026-12-09: The compact tool defers to agent_settled and awaits the compaction

- **Status:** active
- **Decision:** The compact tool's `execute()` only sets a flag; the `agent_settled` handler calls `ctx.compact()` wrapped in a promise that resolves on `onComplete` or `onError`, and awaits it.
- **Why:** `ctx.compact()` calls `session.compact()`, which starts with `await this.abort()` and would abort the calling tool's own turn. Awaiting fixes a second bug found live: printer modes exit when the prompt loop finishes, killing fire-and-forget compactions mid-flight.
- **Rejected:** Calling `ctx.compact()` from `execute()` (aborts the in-flight run). Firing and forgetting at settle (the compaction dies with the process in headless runs).

## 2026-12-09: Side calls see only the summarize side of the preparation

- **Status:** active
- **Decision:** Side calls carry `messagesToSummarize`, `turnPrefixMessages`, and `previousSummary` from the preparation, never the kept tail.
- **Why:** On overflow the full live context already exceeded the window; adding the 20k-token kept tail could overflow the side call itself.
- **Rejected:** Showing the model its full live context during prompt authoring.

## 2026-12-09: The bash tool is pi's built-in definition under its own name

- **Status:** active
- **Decision:** `src/bash.ts` registers `createBashToolDefinition(cwd)` results under the built-in name `bash` and wraps `execute` only to append a `[command took X.Xs; context N% of window]` status line.
- **Why:** Registering under the built-in slot inherits pi's renderer, truncation, PTY semantics, and result shape for free. The status line gives the model per-call duration and window fill, which pi otherwise exposes only in `structuredContent` (invisible to the model).
- **Rejected:** A custom bash implementation (duplicates renderer and process-tree handling). A `detach` tool parameter (each command already runs in its own process group, so `nohup <cmd> > <log> 2>&1 &` is in-band).

## 2026-12-09: Descriptive prompt replaces pi's system prompt; activation happens at session_start

- **Status:** active
- **Decision:** `before_agent_start` returns the ~200-word runtime prompt as the full system prompt. Tool activation (`bash` and `compact` only) runs in the `session_start` handler.
- **Why:** The Freehand prompt must contain no rules, so pi's default prompt is replaced, not appended to. pi rejects action methods during extension load (failed live first), so activation moves to session start.
- **Rejected:** Appending Freehand text to pi's prompt (leaves the rules in context). Activating tools in the factory.

## 2026-12-09: The meter is queued as nextTurn; cost is an in-memory estimate

- **Status:** active
- **Decision:** After each settled run the meter is sent with `deliverAs: "nextTurn"`; cost accumulates from each turn's reported usage at the current model's rates and resets when the process restarts.
- **Why:** Steer or followUp delivery can trigger model runs, which would make the model answer its own meter, looping. No session-cost API exists on the extension context, so an estimate labeled as such is the honest option.
- **Rejected:** `deliverAs: "steer"` (risks meter-response loops). Walking session usage entries for exact cost (entries do not carry per-model rates).

## 2026-12-09: npm + Biome + knip + rust-just + vitest

- **Status:** active
- **Decision:** Keep the existing npm lockfile; add Biome (lint and format, 120 columns), `tsc --noEmit`, knip (dead code and unused exports), the Justfile task runner with the `rust-just` devDependency, and vitest. All gates run through `just lint` / `just check`.
- **Why:** The skill's TS standard is Biome plus knip; the existing lockfile pins the package manager; `rust-just` ships the real just binary through npm so the gate is hermetic (brew was unavailable in the setup sandbox).
- **Rejected:** Bun or pnpm migration (churn against an existing lockfile). ESLint + Prettier (two tools, slower). Requiring a system-level just install (breaks fresh clones without it).

## 2026-12-09: No comments in new code

- **Status:** active
- **Decision:** New code carries no inline comments, commented-out code, or TODO markers; non-obvious rationale goes into this file.
- **Why:** This is the repository rule from the agentic setup; prose rationale in a decisions log survives refactors better than scattered comments.
- **Rejected:** TSDoc on every export (earlier template convention; existing doc comments predate this rule and are retained until their files are next touched).
