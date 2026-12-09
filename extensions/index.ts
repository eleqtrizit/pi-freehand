import { type AssistantMessage, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildCliGuidelines, findInstalledClis, PREFERRED_CLIS } from "../src/cli-tools.ts";
import { registerCompactTool } from "../src/compact-tool.ts";
import { type CompactionDeps, modelAuthoredCompaction } from "../src/compaction.ts";
import { registerMeter } from "../src/meter.ts";
import { buildPromptGuidelines } from "../src/prompt.ts";
import { platformShellTool, registerShellTool } from "../src/shell.ts";

/**
 * pi-freehand: the Freehand idea inside the pi harness (microsoft/FreeHand).
 *
 * - One shell tool (bash, or PowerShell on Windows) with model-set timeouts
 *   and a per-result status line; detached jobs run via nohup.
 * - The file tools (read, edit, write, grep, find, ls) are disabled
 *   per platform; everything else, including tools from MCP servers or other
 *   extensions such as web search, stays active.
 * - Pi's system prompt keeps its structure (AGENTS.md, skills, docs), but its
 *   guideline bullets are replaced with pi-freehand's tool-reality guidance.
 * - The model manages its own context through a compact tool whose summarizer
 *   instructions the model authors itself; those instructions are never stored
 *   in session history (only the resulting summary is).
 * - If the context overflows the window before compaction happens, pi's
 *   recovery compacts from the last non-overflowed point and the interrupted
 *   work is retried there.
 */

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
  let cliGuidelines: string[] = [];

  registerShellTool(pi, cwd);
  registerCompactTool(pi);
  registerMeter(pi);

  // Tool activation must happen after load: action methods are unavailable
  // while extensions are still loading. Start from the active set so pi's own
  // defaults and other sources' tools (MCP web search, other extensions)
  // survive; only the disabled file tools are removed. Tools that register
  // later stay active by default. The PATH scan for preferred CLIs runs once
  // per session and is cached so the prompt stays stable between runs.
  pi.on("session_start", async () => {
    void pi.setActiveTools(withoutDisabledTools(pi.getActiveTools()));
    cliGuidelines = buildCliGuidelines(findInstalledClis(PREFERRED_CLIS));
  });

  // Replace pi's guideline bullets with pi-freehand's tool-reality guidance.
  // The rest of the prompt (preamble, tool list, docs, AGENTS.md, skills)
  // stays; pi diffs the changed "rules" section and patches it in place.
  pi.on("before_agent_start", async (event) => {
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
  // failure, fall back to pi's default compaction.
  pi.on("session_before_compact", async (event, ctx) => {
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
