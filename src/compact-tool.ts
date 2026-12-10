import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface CompactController {
  isCompactRequested(): boolean;
}

export function registerCompactTool(pi: ExtensionAPI, isEnabled: () => boolean): CompactController {
  let compactRequested = false;

  const clearRequest = () => {
    compactRequested = false;
  };

  pi.on("session_start", clearRequest);
  pi.on("session_tree", clearRequest);
  pi.on("session_compact", clearRequest);

  pi.registerTool({
    name: "compact",
    label: "Compact context",
    description:
      "Condense earlier session history into a summary, keeping recent messages. " +
      "You will be asked to write the summarizer instructions yourself when it runs; " +
      "they are used once and never stored. Runs after the current turn settles.",
    promptSnippet: "Condense earlier history into a summary whose summarizer instructions you write yourself",
    parameters: Type.Object({}),
    defaultActive: false,
    exposure: "model-only",
    async execute() {
      if (!isEnabled()) {
        return {
          content: [
            {
              type: "text",
              text: "pi-freehand is disabled; compaction was not scheduled.",
            },
          ],
          details: {},
        };
      }
      compactRequested = true;
      return {
        content: [
          {
            type: "text",
            text:
              "Compaction scheduled. It runs after this turn settles. Your summarizer " +
              "instructions will be requested in a separate call; earlier history will be " +
              "replaced by the resulting summary, and your recent messages are kept.",
          },
        ],
        details: {},
      };
    },
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!compactRequested) {
      return;
    }
    compactRequested = false;
    if (event.aborted || !isEnabled()) {
      return;
    }
    let finished = false;
    await new Promise<void>((resolve) => {
      const finish = (callback: () => void) => {
        if (finished) {
          return;
        }
        finished = true;
        try {
          callback();
        } catch {
        } finally {
          resolve();
        }
      };
      try {
        ctx.compact({
          onComplete: () => {
            finish(() => {
              pi.sendMessage(
                {
                  customType: "pi-freehand-compaction-done",
                  content:
                    "Compaction completed. Earlier history was condensed by the summarizer " +
                    "into the summary above; your recent messages are intact. Continue your work.",
                  display: true,
                },
                { triggerTurn: true },
              );
            });
          },
          onError: (error) => {
            finish(() => {
              if (error.message === "Compaction cancelled" || ctx.mode === "tui") {
                return;
              }
              ctx.ui.notify(`Compaction failed: ${error.message}`, "error");
            });
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        finish(() => {
          ctx.ui.notify(`Compaction failed: ${message}`, "error");
        });
      }
    });
  });

  return {
    isCompactRequested: () => compactRequested,
  };
}
