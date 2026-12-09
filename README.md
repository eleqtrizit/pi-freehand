# pi-freehand

A [pi coding agent](https://github.com/earendil-works/pi-coding-agent) extension that applies the Freehand idea ([microsoft/FreeHand](https://github.com/microsoft/FreeHand)): leave the decisions to the model. One bash tool, a short descriptive runtime prompt, a per-run meter, and a compact tool whose summarizer instructions the model writes itself.

Use it with a frontier model. The extension removes the scaffolding that helps weak models and constrains strong ones.

## Quickstart

```bash
pi install https://github.com/eleqtrizit/pi-freehand
```

> **Warning:** Loading this extension disables every tool except `bash` and `compact`, including read, edit, write, search tools, skills' tools, and MCP tools. It also replaces pi's full system prompt, dropping AGENTS.md guidance, skill listings, and runtime rules from the model's context. The model must do everything through the shell that the harness normally does for it. Disable the extension to restore the normal loadout and prompt.

## What it does

- **One bash tool.** Registers pi's built-in `bash` under its own name (real renderer, model-set timeouts, output truncation) and deactivates every other tool. Every result ends with a status line: `[command took 3.2s; context 42% of window]`. Detached jobs run with `nohup <command> > <log> 2>&1 &`.
- **A descriptive runtime prompt.** Replaces pi's full system prompt with about 200 words of runtime facts: the working directory, the date, the bash tool, the meter, and the compact tool. No rules, workflows, or reminders.
- **A per-run meter.** After each settled run, the model receives a `[meter]` message: context tokens out of the window, the last request's token split with the cached share, an estimated cost, and elapsed time.
- **Model-authored compaction.** The `compact` tool takes no parameters. When compaction runs (from the tool, `/compact`, the context threshold, or overflow recovery), the model is asked in a throwaway side call to write the summarizer instructions from its own history. A second side call runs those instructions over the history and produces the summary. On any side-call failure, pi's default compaction runs instead.

### The prompt-never-stored invariant

The compaction prompt exists only inside the two side calls. It is never a tool argument, never a session entry, and never sent back to the session. The session stores only the resulting summary. `tests/compaction.test.ts` asserts this, and the live proof run in `docs/spikes.md` greps the session file for the side-call texts and finds nothing.

### Overflow recovery

If the context grows past the window before compaction happens, pi's built-in recovery applies: it omits the failed assistant attempt, compacts from the last point that still fit, and retries the interrupted work on the compacted base. Our hook makes that recovery use the model-authored prompt, so the model sees its own history at that point and decides what survives. This path was verified against the pi 1.8.0 source in `docs/spikes.md`.

## Running from a checkout

Run directly:

```bash
pi -e ./extensions/index.ts
```

Or copy the repo into `~/.pi/agent/extensions/` (or a project's `.pi/extensions/`) for auto-discovery with `/reload`.

## Settings

The `compact` tool always works. Automatic compaction timing comes from pi's settings (`~/.pi/agent/settings.json` or a project's `.pi/settings.json`):

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

Keep `enabled: true`: it also powers the overflow-recovery safety net. For a Freehand-like default, where the model decides via the `compact` tool and the harness only intervenes near the window edge, set `reserveTokens` to a small value such as `1000`. All compaction summaries are model-authored regardless of the trigger.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest run
```

The layout:

```
extensions/index.ts     Extension entry point: registrations and hook wiring
src/prompt.ts           The descriptive runtime prompt builder
src/compact-tool.ts     The compact tool and its deferred, awaited trigger
src/compaction.ts       The two side calls and the session_before_compact hook
src/meter.ts            The per-run meter
tests/                  Vitest suites for each module
docs/spikes.md          Verified findings against the pi 1.8.0 runtime
```

Requires pi 1.8.0 or later.
