import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * The compact tool: the model's handle on its own context.
 *
 * The tool takes no parameters on purpose. The summarizer instructions are not
 * tool input (that would store the compaction prompt in session history):
 * when compaction actually runs, the session_before_compact hook asks the
 * model for them in a throwaway side call.
 *
 * ctx.compact() aborts the current agent operation, so a tool calling it from
 * execute() would abort its own turn (verified against pi 1.8.0, see
 * docs/spikes.md). The tool therefore only schedules; the agent_settled
 * handler fires the compaction once the run is over.
 */

/** True from the compact call until the settled handler consumes it. */
let compactRequested = false;

/** Exposed for tests. */
export function isCompactRequested(): boolean {
  return compactRequested;
}

export function registerCompactTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "compact",
    label: "Compact context",
    description:
      "Condense earlier session history into a summary, keeping recent messages. " +
      "You will be asked to write the summarizer instructions yourself when it runs; " +
      "they are used once and never stored. Runs after the current turn settles.",
    promptSnippet: "Condense earlier history into a summary whose summarizer instructions you write yourself",
    parameters: Type.Object({}),
    async execute() {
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

  pi.on("agent_settled", async (_event, ctx) => {
    if (!compactRequested) {
      return;
    }
    compactRequested = false;
    // Await the compaction by wrapping its fire-and-forget callbacks in a
    // promise: printer modes exit when the prompt loop finishes, which would
    // otherwise race this compaction and kill it mid-flight.
    let finished = false;
    await new Promise<void>((resolve) => {
      ctx.compact({
        onComplete: () => {
          if (finished) {
            return;
          }
          finished = true;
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
          resolve();
        },
        onError: (error) => {
          if (finished) {
            return;
          }
          finished = true;
          ctx.ui.notify(`Compaction failed: ${error.message}`, "error");
          resolve();
        },
      });
    });
  });
}
