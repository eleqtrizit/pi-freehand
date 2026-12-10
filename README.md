# pi-freehand

A [pi coding agent](https://github.com/earendil-works/pi-coding-agent) extension that applies the Freehand idea ([microsoft/FreeHand](https://github.com/microsoft/FreeHand)): leave the decisions to the model. One platform shell tool (bash on macOS and Linux, PowerShell on Windows), tool-reality prompt guidance, a per-run meter, and a compact tool whose summarizer instructions the model writes itself.

Use it with a frontier model. The extension removes the scaffolding that helps weak models and constrains strong ones.

## Quickstart

```bash
pi install https://github.com/eleqtrizit/pi-freehand
```

pi-freehand starts disabled. Run `/freehand` in a pi session and pick from the menu:

- **Enable permanently for this folder (`./.pi/settings.json`)** writes `{"freehand": {"enabled": true}}` to the current folder's `.pi/settings.json` and activates immediately. Folder settings override global settings when the project is trusted.
- **Enable temporarily for this session** activates until the next `session_start` without touching disk.
- **Enable permanently globally (`~/.pi/agent/settings.json`)** writes `{"freehand": {"enabled": true}}` to `~/.pi/agent/settings.json` and activates immediately.
- The matching **Disable** choices work the same way in the other direction.

> **Warning:** Enabling pi-freehand disables pi's file tools. The model reads, edits, and searches files through the shell instead. Everything else stays as pi configures it. Disable it again with `/freehand` to restore the normal loadout.

### What stays available and what gets disabled

Available after enabling with `/freehand`:

| Stays available                                        | Notes                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `bash`                                                 | The one shell tool on macOS and Linux; model-set timeouts, per-result status line                                         |
| `powershell`                                           | The one shell tool on Windows, in bash's place: only one of the two shells is ever active                                 |
| `compact`                                              | Model-authored compaction                                                                                                 |
| `codemode`                                             | Activated automatically when registered (built-in in pi CLI); deactivated on disable if pi-freehand activated it          |
| MCP and other-extension tools (for example web search) | Stay active, including ones you install later                                                                             |
| Your AGENTS.md guidance                                | Stays in the system prompt's project context                                                                              |
| Skills                                                 | Stays listed and invocable on macOS and Linux (on Windows, pi 1.8.0 omits `<skills>` when `read` and `bash` are disabled) |
| pi's prompt structure (preamble, tool list, docs)      | Keeps its shape, but pi's guideline bullets are replaced with pi-freehand's tool-reality guidance                         |
| The per-run meter and overflow recovery                | Extension features                                                                                                        |

Disabled on every platform:

| Disabled                   | The model uses instead                                        |
| -------------------------- | ------------------------------------------------------------- |
| `read`                     | Shell commands (`cat`, `sed`)                                 |
| `edit`                     | Shell commands (`sed`, heredocs, patch tools)                 |
| `write`                    | Shell redirection                                             |
| `grep`                     | `rg` / `grep` in the shell                                    |
| `find`                     | `fd` / `fdfind` / `find` in the shell                         |
| `ls`                       | `ls` in the shell                                             |
| The other platform's shell | The platform's own shell stays; only one shell tool is active |

pi 1.8.0 ships no web-search tool of its own; if you add one through an MCP server, it stays active. Skills whose instructions assume the disabled file tools (for example, a skill that says "use the read tool") still load, but the model substitutes shell commands for those steps.

## What it does

- **One platform shell tool.** Uses pi's built-in shell (bash on macOS and Linux; PowerShell on Windows) with your configured `shellPath` and `shellCommandPrefix` intact, and disables pi's file tools (`read`, `edit`, `write`, `grep`, `find`, `ls`) plus the other platform's shell when enabled. Everything else stays active, including MCP servers' and other extensions' tools. Hooks on `tool_call` and `tool_result` snapshot existing text files before each command and automatically append a `[file changes]` unified diff whenever a command modifies existing files (newly created files are ignored), followed by a status line: `[command took 3.2s; context 42% of window]`. Detached jobs run with `nohup <command> > <log> 2>&1 &` on Unix or `Start-Process` on Windows.
- **Our own prompt guidance.** Pi's built-in guideline bullets in the system prompt's `<rules>` section are replaced with pi-freehand's tool-reality guidance: shell-first file work, automatic `[file changes]` diffs, reusable `.tools/` scripts documented in `AGENTS.md`, the compact tool and its never-stored instructions, the status line, the meter, and overflow behavior. A dedicated `<file-editing>` section gives platform-specific patterns for targeted line-range reads and atomic, assertion-checked edits. When a `SYSTEM.md` custom prompt is active, the rules are injected into a dedicated `<pi-freehand>` section alongside `<file-editing>`. The rest of pi's prompt keeps its shape: preamble, tool list, docs pointer, your AGENTS.md, skills, and MCP tool guidelines.
- **Auto-detected CLI guidance.** When enabled, the extension scans pi's managed `~/.pi/agent/bin` directory and PATH for preferred CLIs and names the winners in the prompt: `rg` over `grep`, `fd` or `fdfind` over `find`, plus presence bullets for `jq`, `yq`, `sd`, and `tree` when installed.
- **A per-run meter.** After each settled run, the model receives a `[meter]` message: context tokens out of the window, the last request's token split with the cached share, an estimated cost, and elapsed time.
- **Model-authored compaction.** The `compact` tool takes no parameters. When compaction runs (from the tool, `/compact`, the context threshold, or overflow recovery), the model is asked in a throwaway side call to write the summarizer instructions from its own history (incorporating any `/compact <instructions>` focus without storing it). A second side call runs those instructions over the history and produces the summary. On any side-call failure, pi's default compaction runs instead.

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
git config core.hooksPath .githooks
npx just check      # format/lint, tsc --noEmit, knip, and vitest run
```

The layout:

```
extensions/index.ts     Extension entry point: hook wiring, tool policy, /freehand command
src/enablement.ts       Disabled-by-default state, /freehand menu, atomic settings.json I/O
src/shell.ts            Platform shell detection, status line, and file-change diff hooks
src/file-changes.ts     Existing-file snapshot tracker and unified diff formatter
src/prompt.ts           Tool-reality prompt guidance builder
src/cli-tools.ts        Managed bin and PATH scan for preferred CLIs (rg, fd, jq, yq, sd, tree)
src/compact-tool.ts     The compact tool and its deferred, awaited trigger
src/compaction.ts       The two side calls and the session_before_compact hook
src/meter.ts            The per-run meter
tests/                  Vitest suites for each module
docs/spikes.md          Verified findings against the pi 1.8.0 runtime
```

Requires pi 1.8.0 or later.
