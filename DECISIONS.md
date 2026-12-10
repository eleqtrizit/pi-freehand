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

- **Status:** superseded by 2026-12-09 (tool_result status line entry)
- **Decision:** `src/bash.ts` registers `createBashToolDefinition(cwd)` results under the built-in name `bash` and wraps `execute` only to append a `[command took X.Xs; context N% of window]` status line.
- **Why:** Registering under the built-in slot inherits pi's renderer, truncation, PTY semantics, and result shape for free. The status line gives the model per-call duration and window fill, which pi otherwise exposes only in `structuredContent` (invisible to the model).
- **Rejected:** A custom bash implementation (duplicates renderer and process-tree handling). A `detach` tool parameter (each command already runs in its own process group, so `nohup <cmd> > <log> 2>&1 &` is in-band).

## 2026-12-09: Descriptive prompt replaces pi's system prompt; activation happens at session_start

- **Status:** superseded by 2026-12-09 (second entry)
- **Decision:** `before_agent_start` returns the ~200-word runtime prompt as the full system prompt. Tool activation (`bash` and `compact` only) runs in the `session_start` handler.
- **Why:** The Freehand prompt must contain no rules, so pi's default prompt is replaced, not appended to. pi rejects action methods during extension load (failed live first), so activation moves to session start.
- **Rejected:** Appending Freehand text to pi's prompt (leaves the rules in context). Activating tools in the factory.

## 2026-12-09: Keep pi's prompt, AGENTS.md, skills, and the search tools

- **Status:** superseded by 2026-12-09 (denylist entry)
- **Decision:** `before_agent_start` appends the `<pi-freehand>` runtime facts section to pi's chained system prompt instead of replacing it, and the active tool list becomes `bash`, `compact`, `grep`, `find`, and `ls`.
- **Why:** Full replacement deleted AGENTS.md guidance, skill listings, and pi's built-in guidance from the model's context, and deactivated the search tools. The maintainer judged that collateral damage unacceptable for daily use; the model-authored compaction and meter, the parts unique to pi-freehand, do not depend on prompt replacement.
- **Rejected:** Keeping full replacement (loses project context the model relies on). Re-enabling every built-in tool ( reintroduces the tool sprawl Freehand removes; read, edit, and write stay off deliberately).

## 2026-12-09: Denylist activation; file tools off, everything else stays

- **Status:** superseded by 2026-12-09 (platform shell and own guidance entry)
- **Decision:** Prompt handling keeps the appended-section approach. Tool activation switches from an allowlist to a denylist: at `session_start`, the extension takes `pi.getActiveTools()` and removes `read`, `edit`, `write`, `grep`, `find`, `ls`, and `powershell`. Tools that register later stay active by default.
- **Why:** The maintainer wants AGENTS.md and skills available (kept via the appended prompt) and wants a web-search tool available if one is installed. pi 1.8.0 ships no web-search tool, so web search arrives through MCP servers or other extensions; a fixed allowlist would disable those unrecognized tools. The file tools go because the model reaches files and search through bash instead.
- **Rejected:** Allowlist `["bash", "compact", ...]` (silently disables any future web-search MCP). Recomputing the denylist every run (overrides the user's mid-session tool toggles). Keeping `grep`/`find`/`ls` active (maintainer explicitly wants them disabled).

## 2026-12-09: One platform shell; our guidance replaces pi's guideline bullets

- **Status:** active
- **Decision:** The model gets exactly one shell tool: PowerShell on Windows, bash everywhere else; the non-platform shell joins the denylist. Pi's prompt guidelines are set in `before_agent_start` by mutating `systemPromptOptions.promptGuidelines` (ours) and setting built-in `toolGuidelines` keys to `[]` (preserving MCP and other extensions' tool guidelines, and preventing turn 2+ resurrection when pi merges `_baseSystemPromptOptions.toolGuidelines`). The rest of pi's prompt keeps its shape, so AGENTS.md project context, skills, the tool list, and the docs pointer survive.
- **Why:** On Windows pi ships `powershell` as an optional built-in tool alongside default `bash`, so the maintainer made the shell choice platform-aware rather than disabling powershell everywhere. Pi's built-in tool guidelines describe tools the model no longer has; the maintainer wants guidance that states the actual tool reality. Mutating `promptGuidelines` and zeroing built-in `toolGuidelines` keeps pi's section-diffing and allows other extensions and dynamic tools to keep their rules, while preserving the prompt cache.
- **Rejected:** Replacing the full system prompt again (deletes AGENTS.md and skills). Keeping pi's guidance alongside ours (contradicts the tool reality; doubles the rule noise). Registering both shells on Windows (two shell tools breaks the one-shell premise).

## 2026-12-09: Disabled by default; /freehand enables permanently or per session

- **Status:** active
- **Decision:** pi-freehand is inert until the user runs `/freehand` and picks from a menu: enable permanently (writes `freehand.enabled` to the global `~/.pi/agent/settings.json`), enable for this session only, or the two disable equivalents. Every hooked behavior (tool policy, guidance replacement, meter, shell status line, model-authored compaction) gates on `isFreehandEnabled()`; a session override wins until the next `session_start`, which rereads the settings file.
- **Why:** The maintainer wants pi's default behavior untouched for everyone until they opt in. The settings key was verified against pi 1.8.0: unknown top-level settings keys are tolerated, so no schema errors surface.
- **Rejected:** Enabling at load when the key is absent (opt-out by default). Storing the flag in an extension-internal file instead of settings.json (the maintainer specified settings.json). Unregistering tools on disable (pi 1.8.0 has no unregister API; disable restores the tracked tool changes and drops `compact`, while the `tool_result` hook becomes inert immediately).

## 2026-12-09: Auto-detected CLI bullets in the prompt guidance

- **Status:** active
- **Decision:** When applying the enabled tool policy (`session_start` when enabled, or `/freehand` enable), `src/cli-tools.ts` scans pi's managed `~/.pi/agent/bin` directory and PATH once for a preferred-CLI list (`rg`, `fd`, `fdfind`, `jq`, `yq`, `sd`, `tree`), caches the result, and the guidance build inserts a bullet per hit: "Use ripgrep (rg) as the grep tool, else grep", "Use fd as the find tool, else find" (or the `fdfind` spelling), and presence bullets for the processing and overview tools.
- **Why:** The model runs everything through the shell; telling it which fast CLIs exist avoids failed probes and slow fallbacks. Checking regular executable files prevents false positives on directories in PATH, and scanning pi's managed bin picks up pi-installed `rg`/`fd`. Caching keeps the bullets stable between runs so pi's prompt-section diffing does not break the provider prompt cache.
- **Rejected:** Probing CLIs with live shell calls (slower, spawns processes). Detecting per run instead of per session (churns the prompt cache). Announcing `bat`, `eza`, `delta`, or `fzf` (human-facing niceties; no speed value to an agent).

## 2026-12-09: The meter is queued as nextTurn; cost prefers pi-ai's calculated total

- **Status:** superseded by 2026-12-09 (lazy before_agent_start meter entry)
- **Decision:** After each non-aborted settled run (skipped when compaction is pending for that settle), the meter is sent with `deliverAs: "nextTurn"`. Cost accumulates in memory from each successful assistant turn's `usage.cost.total` when available (falling back to `ctx.model.cost` rates otherwise), and resets on `session_start` or process restart.
- **Why:** Steer or followUp delivery can trigger model runs, which would make the model answer its own meter, looping. Preferring `usage.cost.total` preserves tiered long-context pricing, 1h cache writes, provider-billed totals, and virtual-model routing. Skipping the meter when `compact` is pending avoids injecting stale pre-compaction context fill into the post-compaction continuation turn.
- **Rejected:** `deliverAs: "steer"` (risks meter-response loops). Computing cost solely from flat `ctx.model.cost` rates (under-reports tiered pricing, 1h cache writes, and virtual models).

## 2026-12-09: npm + Biome + knip + rust-just + vitest

- **Status:** active
- **Decision:** Keep the existing npm lockfile; add Biome (lint and format, 120 columns), `tsc --noEmit`, knip (dead code and unused exports), the Justfile task runner with the `rust-just` devDependency, and vitest. All gates run through `just lint` / `just check`.
- **Why:** The skill's TS standard is Biome plus knip; the existing lockfile pins the package manager; `rust-just` ships the real just binary through npm so the gate is hermetic (brew was unavailable in the setup sandbox).
- **Rejected:** Bun or pnpm migration (churn against an existing lockfile). ESLint + Prettier (two tools, slower). Requiring a system-level just install (breaks fresh clones without it).

## 2026-12-09: Shell status line via tool_result hook instead of overriding built-in shell

- **Status:** active
- **Decision:** `src/shell.ts` attaches the `[command took X.Xs; context N% of window]` line through a `tool_result` event handler on the platform shell (`bash` on POSIX, `powershell` on Windows), inserting it before any trailing truncation footer and forwarding `structuredContent`.
- **Why:** Re-registering `createBashToolDefinition(cwd)` under the `"bash"` name replaced pi's built-in definition without the user's `shellPath` or `shellCommandPrefix` settings and left the override active after mid-session disable. Using `tool_result` preserves all pi shell settings, keeps mid-session disable 100% inert, and placing the status line before a trailing truncation footer keeps pi's TUI truncation-footer deduplication intact.
- **Rejected:** Re-registering `createBashToolDefinition`/`createPowerShellToolDefinition` under the built-in tool name (drops `shellPath` and `shellCommandPrefix` and leaves a permanent tool override).

## 2026-12-09: No comments in code

- **Status:** active
- **Decision:** Code in `extensions/`, `src/`, and `tests/` carries no inline comments, commented-out code, or TODO markers; non-obvious rationale goes into this file.
- **Why:** This is the repository rule from the agentic setup; prose rationale in a decisions log survives refactors better than scattered comments.
- **Rejected:** TSDoc on every export and inline comments in test files.

## 2026-12-09: Per-instance enablement state, lifecycle tool restoration, and compaction cost accounting

- **Status:** active
- **Decision:** Encapsulate enablement state inside `createEnablementState()` per `registerFreehand()` call; restore tool changes on `session_shutdown` (`reason: "reload"`) and re-sync on `session_tree`; clear deferred `compact` requests on `session_compact` and `session_tree`; mark `compact` `exposure: "model-only"`; accumulate `session_compact` LLM usage into the meter; forward `/compact` `customInstructions` into the throwaway prompt-authoring side call and return `{ cancel: true }` on aborts; resolve symlinks and preserve file mode on atomic `settings.json` writes.
- **Why:** Verified against pi 1.8.0 runtime source (`docs/spikes.md`): extension modules are cached across `/new`, `/resume`, and `/fork`; `/reload` snapshots active tools right after `session_shutdown`; `/tree` restores transcript tools without `session_start`; auto-compaction fires before `agent_settled`; manual `compact()` falls through into default compaction unless aborted hooks return `{ cancel: true }`; and `renameSync` without `realpathSync`/`chmodSync` breaks symlinked dotfiles and tight file permissions.
- **Rejected:** Module-level enablement singletons (leak `sessionOverride` across `/new` and multi-session processes). Leaving reload/tree desynced (permanently drops file tools after `/reload`). Returning `undefined` on abort (triggers unwanted default compaction on manual cancel).

## 2026-12-09: Lazy before_agent_start meter delivery and preserved extension promptGuidelines

- **Status:** active
- **Decision:** `src/meter.ts` marks a pending flag on successful, non-aborted `agent_settled` runs, clears it on `session_start`, `session_compact`, and `session_tree` (also accounting for `session_tree` branch summary usage and clearing stale `lastUsage`), and formats/returns `{ message }` lazily in `before_agent_start` only while enabled. `extensions/index.ts` appends pi-freehand rules via `promptGuidelines.push(...)` rather than overwriting the array.
- **Why:** Verified against pi 1.8.0 (`docs/spikes.md`): `deliverAs: "nextTurn"` appends to `_pendingNextTurnMessages`, which survives mid-session disable, manual `/compact`, `/tree`, and `/reload`, leaking stale meters into later turns; returning `{ message }` from `before_agent_start` injects the identical custom message in `_prepareRun()` while staying lazily gated and fresh, and also eliminates handler-order coupling with `compact-tool.ts`. Pi core leaves `promptGuidelines` empty for extensions, so overwriting it clobbered earlier extensions' rules.
- **Rejected:** Eager `deliverAs: "nextTurn"` queuing on `agent_settled` (leaks stale meters across disable/compact/tree/reload and drops meters when a deferred compact fails). Overwriting `systemPromptOptions.promptGuidelines` (wipes earlier extensions' guidelines).

## 2026-12-09: Activate registered codemode via setActiveTools and add per-folder settings

- **Status:** active
- **Decision:** When pi-freehand is enabled, `extensions/index.ts` checks `pi.getAllTools()` for a non-hidden `codemode` tool, activates it via `pi.setActiveTools()`, and tracks `addedCodemode` so mid-session disable and `/reload` deactivate `codemode` only if pi-freehand activated it. `/freehand` offers permanent folder (`./.pi/settings.json`), temporary session, and permanent global (`~/.pi/agent/settings.json`) enable and disable choices. Startup precedence is session override, then trusted folder `./.pi/settings.json` (`freehand.enabled` when boolean), then global `~/.pi/agent/settings.json`, then `false`.
- **Why:** In pi 1.8.0, `builtin:codemode` loads by default with `defaultActive: false` and `codemode.mode` defaults to `"on"`. Activating it through `setActiveTools()` enables codemode without replacing `builtin:codemode` at load time, keeping pi-freehand inert while disabled and leaving `codemode`'s built-in prompt guideline intact. Reading `<cwd>/.pi/settings.json` only when `ctx.isProjectTrusted()` is true matches pi's `SettingsManager` trust model so untrusted repositories cannot auto-enable the extension.
- **Rejected:** Replacing `builtin:codemode` at extension load time with `createCodemodeExtension({ mode: "on" })` (alters pi even while pi-freehand is disabled). Reading `<cwd>/.pi/settings.json` without checking `ctx.isProjectTrusted()` (bypasses pi's project trust gate).

## 2026-12-09: Structured file-editing prompt section with conditional read-image rule

- **Status:** active
- **Decision:** `src/prompt.ts` exports `buildFileEditingSection()`, and `before_agent_start` assigns it to `event.systemPromptOptions.sections["file-editing"]` in both default and `SYSTEM.md` (`customPrompt`) modes. Unix uses bash-mode instructions (`rg -n`, `nl -ba | sed -n`, single-quoted `python3 - <<'PYEOF'` with exact match assertions, unified diff output, and atomic `.tmp` replacement); Windows emits a PowerShell equivalent (`@' ... '@ | python -`, `$env:TEMP`). The `read-image` text-file restriction appears only when `event.systemPromptOptions.selectedTools` includes `"read-image"`.
- **Why:** `promptGuidelines` renders flat `- ` bullets inside `<rules>`, which breaks multi-line Markdown headings and fenced code blocks. A dedicated `sections["file-editing"]` block renders cleanly as `<file-editing>` in pi 1.8.0 and stays stable across turns for prompt caching. Gating the `read-image` sentence on active tools prevents referencing a tool that is not installed in the session.
- **Rejected:** Putting the multi-line Markdown block inside `promptGuidelines` (mangles formatting in `<rules>`). Emitting POSIX heredoc and `nl`/`sed` syntax on Windows (fails in PowerShell). Mentioning `read-image` unconditionally when no `read-image` tool is active (confuses the model about unavailable tools).
