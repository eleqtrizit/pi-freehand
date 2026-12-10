# pi-freehand

A pi coding agent extension implementing the Freehand idea (microsoft/FreeHand) inside the pi harness: one platform shell tool, automatic `codemode` activation when registered, pi-freehand's own prompt guidance in place of pi's guideline bullets, a per-run meter, and model-authored compaction whose prompt is never stored in session history. Disabled by default; the `/freehand` command enables or disables it permanently per folder (`./.pi/settings.json`), temporarily for the session, or permanently globally (`~/.pi/agent/settings.json`). TypeScript; pi 1.8.0+ loads it via jiti, so there is no build step.

## Entry Points and Glossary

| Path                  | Role                                                                        |
| --------------------- | --------------------------------------------------------------------------- |
| `extensions/index.ts` | Extension entry point: tool registration, guidance replacement, hook wiring |
| `src/prompt.ts`       | The tool-reality guidance bullets that replace pi's prompt guidelines       |
| `src/enablement.ts`   | Disabled-by-default state, /freehand menu, and settings.json persistence    |
| `src/cli-tools.ts`    | PATH scan for preferred CLIs (rg, fd, jq, yq, sd, tree) and their bullets   |
| `src/shell.ts`        | Platform shell detection and `tool_result` status line hook                 |
| `src/compact-tool.ts` | The parameter-free compact tool and its deferred, awaited trigger           |
| `src/compaction.ts`   | The two model side calls and the `session_before_compact` hook              |
| `src/meter.ts`        | The per-run meter (context, cached share, estimated cost, elapsed)          |
| `tests/`              | Vitest suites, one per module                                               |
| `docs/spikes.md`      | Source-verified pi 1.8.0 runtime facts and live proof runs                  |

Import names: `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `typebox`. The `@mariozechner/*` and `@sinclair/typebox` names are obsolete.

## Commands (Justfile)

Run `just` to list all recipes. The runner comes from the `rust-just` devDependency, so `npx just` works after `npm install` (or install just with `brew install just`).

- `just test [target]` runs the fast unit test suite (run freely while working).
- `just test-e2e [target]` runs the real-runtime and CLI E2E suite against pi 1.8.0.
- `just format` formats all source files.
- `just lint` checks formatting, lint rules, static types, and dead code.
- `just check` runs `lint`, `test`, and `test-e2e` together (also the CI gate).

**Pre-commit rule:** run `just format` and `just lint` only when preparing to commit, not after intermediate edits.

After a fresh clone, enable the repo pre-commit hook:

```bash
git config core.hooksPath .githooks
```

## Architecture Invariants

- **Disabled by default:** every hook, the tool policy, the meter, and the shell status line gate on per-instance `isFreehandEnabled()` (`createEnablementState()`). Permanent flags live under `freehand.enabled` in trusted folder `./.pi/settings.json` (highest file precedence) or global `~/.pi/agent/settings.json`; a session override wins until the next `session_start`. New behavior must be gated the same way.
- **Prompt-never-stored:** the compaction prompt the model authors exists only inside the two side calls in `src/compaction.ts`. It must never become a tool argument, session entry, returned message, or log line. `tests/compaction.test.ts` enforces this; keep it enforced.
- **The compact tool defers:** `ctx.compact()` aborts the current agent operation, so nothing may call it from inside a tool `execute()` or a mid-run event. The trigger lives in the `agent_settled` handler and awaits completion (printer modes otherwise exit mid-compaction).
- **Side-call window safety:** on overflow, the full live context no longer fits the window. Side calls carry only `messagesToSummarize`, `turnPrefixMessages`, and `previousSummary` from the preparation. Never add the kept tail.
- **Own prompt guidance:** `before_agent_start` sets `systemPromptOptions.promptGuidelines` to `src/prompt.ts` guidance and sets built-in file/shell keys in `toolGuidelines` to `[]` (never `delete`, which lets turn 2+ resurrect base entries; preserves MCP and other extensions' tool guidelines). When `SYSTEM.md` (`customPrompt`) is set, guidance is injected into `sections["pi-freehand"]` instead. Pi's prompt keeps the rest of its structure (AGENTS.md project context, skills, docs, tool list). Do not return a full `systemPrompt` replacement: that deletes the project context.
- **Denylist, not allowlist:** when enabled (at `session_start` or via `/freehand`), the extension removes `read`, `edit`, `write`, `grep`, `find`, `ls`, and the non-platform shell (`powershell` except on Windows, where `bash` is removed instead) from the active set, ensures the platform shell, `compact`, and registered `codemode` are active, and tracks only the tools it changed so mid-session disable restores them without dropping late-registered MCP tools or pre-existing `codemode`. Everything else stays active. Do not switch back to an allowlist: it silently disables tools from other sources.
- `pi.setActiveTools()` and other action methods cannot run during extension load; do them in `session_start` or later.

## Code Rules

- **No comments in code.** Do not write inline comments, commented-out code, or `TODO`/`FIXME`/`HACK` notes. Express intent through clear names and small functions. Record non-obvious rationale in `DECISIONS.md`.
- **Read `DECISIONS.md`** before changing architecture, dependencies, or code that looks unusual. Record new architectural decisions there with rejected alternatives.
- **Read `docs/spikes.md`** before changing compaction or anything that depends on pi runtime behavior, and update it when a new runtime fact is verified.
- **Enforce rules in tools first.** Only add prose rules here when no type check, linter, or dead-code check can enforce them.

## Pi Runtime Notes

- pi docs ship in `node_modules/@earendil-works/pi-coding-agent/docs/` after `npm install` (start with `extensions.md`, `compaction.md`).
- Test manually with `pi -e ./extensions/index.ts`.
- Headless proof runs need `--approve` and a project `.pi/settings.json` that lowers `keepRecentTokens`, otherwise compaction fails with "Nothing to compact (session too small)"; use `--mode json` to observe `compaction_start`/`compaction_end` events.

## Maintenance Policy

Update this file rarely. Edit it only when adding or removing an entry point, a major feature or subsystem, or a task runner recipe. Never use it as a work log.
