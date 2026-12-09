import { type AssistantMessage, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildCliGuidelines, findInstalledClis, PREFERRED_CLIS } from "../src/cli-tools.ts";
import { registerCompactTool } from "../src/compact-tool.ts";
import { type CompactionDeps, modelAuthoredCompaction } from "../src/compaction.ts";
import {
  applyMenuChoice,
  baselineToolsOr,
  captureBaselineTools,
  initFromSettings,
  isFreehandEnabled,
  menuOptions,
  resetSessionState,
} from "../src/enablement.ts";
import { registerMeter } from "../src/meter.ts";
import { buildPromptGuidelines } from "../src/prompt.ts";
import { platformShellTool, registerShellTool } from "../src/shell.ts";

/**
 * pi-freehand: the Freehand idea inside the pi harness (microsoft/FreeHand).
 *
 * Disabled by default. Run /freehand and pick enable to activate it for this
 * session only or permanently in the global settings.json. While active:
 *
 * - One shell tool (bash, or PowerShell on Windows) with model-set timeouts
 *   and a per-result status line; detached jobs run via nohup.
 * - The file tools (read, edit, write, grep, find, ls) and the non-platform
 *   shell are disabled; everything else, including tools from MCP servers or
 *   other extensions such as web search, stays active.
 * - Pi's prompt keeps its structure (AGENTS.md, skills, docs), but its
 *   guideline bullets are replaced with pi-freehand's tool-reality guidance,
 *   including auto-detected CLI preferences (rg, fd, jq, ...).
 * - The model manages its own context through a compact tool whose summarizer
 *   instructions the model authors itself; those instructions are never stored
 *   in session history (only the resulting summary is).
 * - If the context overflows the window before compaction happens, pi's
 *   recovery compacts from the last non-overflowed point and the interrupted
 *   work is retried there.
 */

const COMPACT_TOOL_NAME = "compact";

/** Tools pi-freehand disables; the model reaches files through the shell. */
const DISABLED_TOOLS = new Set([
  "read",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  platformShellTool() === "powershell" ? "bash" : "powershell",
]);

/** Strips the disabled tools from a tool-name list, keeping the rest intact. */
export function withoutDisabledTools(toolNames: string[]): string[] {
  return toolNames.filter((name) => !DISABLED_TOOLS.has(name));
}

/** Side calls run through the model registry; they never touch the session. */
function compactionDeps(ctx: ExtensionContext): CompactionDeps {
  const callModel = async (text: string, signal: AbortSignal): Promise<AssistantMessage> => {
    const model = ctx.model;
    if (!model) {
      throw new Error("No model selected");
    }
    const response = await ctx.modelRegistry.complete(
      model,
      {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text }],
            timestamp: Date.now(),
          },
        ],
      },
      { signal, cacheRetention: "none", sessionId: uuidv7() },
    );
    return response;
  };
  return { authorPrompt: callModel, summarize: callModel };
}

export default function registerFreehand(pi: ExtensionAPI) {
  const cwd = process.cwd();
  let toolsRegistered = false;
  let cliGuidelines: string[] = [];

  const registerFreehandTools = () => {
    if (toolsRegistered) {
      return;
    }
    registerShellTool(pi, cwd);
    registerCompactTool(pi);
    toolsRegistered = true;
  };

  /**
   * Applies the tool policy for the current enablement state. The active set
   * is the source of truth: enabled strips the file tools and keeps the rest
   * (compact included); disabled restores the pre-freehand baseline and drops
   * compact. pi has no tool-unregister API, so a disabled-in-session shell
   * wrapper stays in place but is behaviorally identical without its status
   * line; full inertness returns at the next session start.
   */
  const applyToolPolicy = () => {
    const current = pi.getActiveTools();
    if (isFreehandEnabled()) {
      pi.setActiveTools(withoutDisabledTools(current));
      cliGuidelines = buildCliGuidelines(findInstalledClis(PREFERRED_CLIS));
    } else {
      const restored = new Set(baselineToolsOr(current));
      restored.delete(COMPACT_TOOL_NAME);
      pi.setActiveTools([...restored]);
      cliGuidelines = [];
    }
  };

  initFromSettings();
  registerMeter(pi);
  if (isFreehandEnabled()) {
    registerFreehandTools();
  }

  pi.registerCommand("freehand", {
    description: "Enable or disable pi-freehand (permanently or for this session)",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("pi-freehand: run /freehand in an interactive session to use the menu.", "warning");
        return;
      }
      const choice = await ctx.ui.select("pi-freehand", menuOptions());
      if (choice === undefined) {
        return;
      }
      try {
        const result = applyMenuChoice(choice);
        if (!result) {
          return;
        }
        if (isFreehandEnabled()) {
          registerFreehandTools();
        }
        applyToolPolicy();
        ctx.ui.notify(result.message, "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-freehand: ${message}`, "error");
      }
    },
  });

  pi.on("session_start", async () => {
    resetSessionState();
    captureBaselineTools(pi.getActiveTools().filter((name) => name !== COMPACT_TOOL_NAME));
    if (isFreehandEnabled()) {
      registerFreehandTools();
    }
    applyToolPolicy();
  });

  // Replace pi's guideline bullets with pi-freehand's tool-reality guidance.
  // The rest of the prompt (preamble, tool list, docs, AGENTS.md, skills)
  // stays; pi diffs the changed "rules" section and patches it in place.
  pi.on("before_agent_start", async (event) => {
    if (!isFreehandEnabled()) {
      return;
    }
    event.systemPromptOptions.promptGuidelines = buildPromptGuidelines(
      {
        date: new Date().toISOString().slice(0, 10),
        platform: process.platform,
        shellName: platformShellTool() === "powershell" ? "PowerShell" : "bash",
      },
      cliGuidelines,
    );
    event.systemPromptOptions.toolGuidelines = {};
  });

  // Every compaction (compact tool, manual /compact, threshold, overflow
  // recovery) uses summarizer instructions the model writes itself. On any
  // failure, fall back to pi's default compaction. Inactive when disabled.
  pi.on("session_before_compact", async (event, ctx) => {
    if (!isFreehandEnabled()) {
      return undefined;
    }
    try {
      return await modelAuthoredCompaction(event, compactionDeps(ctx));
    } catch (error) {
      const aborted = event.signal.aborted;
      if (!aborted) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Model-authored compaction failed (${message}); using pi's default compaction.`, "warning");
      }
      return undefined;
    }
  });
}
