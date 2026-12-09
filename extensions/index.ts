import { type AssistantMessage, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerBashTool } from "../src/bash.ts";
import { registerCompactTool } from "../src/compact-tool.ts";
import { type CompactionDeps, modelAuthoredCompaction } from "../src/compaction.ts";
import { registerMeter } from "../src/meter.ts";
import { buildRuntimePrompt } from "../src/prompt.ts";

/**
 * pi-freehand: the Freehand idea inside the pi harness (microsoft/FreeHand).
 *
 * - One bash tool with model-set timeouts; detached jobs run via nohup.
 * - A purely descriptive ~200-word runtime prompt; no rules or reminders.
 * - The model manages its own context through a compact tool whose summarizer
 *   instructions the model authors itself; those instructions are never stored
 *   in session history (only the resulting summary is).
 * - If the context overflows the window before compaction happens, pi's
 *   recovery compacts from the last non-overflowed point and the interrupted
 *   work is retried there.
 *
 * Later phases add src/compaction.ts and src/meter.ts; this entry point wires
 * each piece through registerFreehand().
 */

/** The only tools exposed to the model. */
const FREEHAND_TOOLS = ["bash", "compact"] as const;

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

  registerBashTool(pi, cwd);
  registerCompactTool(pi);
  registerMeter(pi);

  // Tool activation must happen after load: action methods are unavailable
  // while extensions are still loading.
  pi.on("session_start", async () => {
    void pi.setActiveTools([...FREEHAND_TOOLS]);
  });

  // Replace pi's full system prompt with the short descriptive runtime prompt
  // on every run. Tool declarations still reach the model through the API.
  pi.on("before_agent_start", async (_event, ctx) => {
    return {
      systemPrompt: buildRuntimePrompt({
        cwd: ctx.cwd,
        date: new Date().toISOString().slice(0, 10),
        platform: process.platform,
      }),
    };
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
