import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { isFreehandEnabled } from "./enablement.ts";

/**
 * The single execution tool: pi's own shell tool for the platform, registered
 * under its built-in name so it inherits the real renderer, result shape,
 * truncation, and model-set timeout handling. On Windows that is PowerShell;
 * everywhere else it is bash. Freehand's "one shell tool" needs no second
 * implementation; the value is in what surrounds it (the prompt guidance,
 * tool activation, and model-authored compaction).
 *
 * Detached jobs need no dedicated parameter: pi's shell backend spawns each
 * command in its own process group, so `nohup <cmd> > <log> 2>&1 &` returns
 * immediately and the log can be polled later.
 *
 * This wrapper extends the result text with a status line so the model sees,
 * on every call, how long the command ran and how full the context window is:
 *
 *   [command took 3.2s; context 42% of window]
 */

/** The shell tool name for the current platform. */
export function platformShellTool(): "bash" | "powershell" {
  return process.platform === "win32" ? "powershell" : "bash";
}

/** Formats the per-call status line the model reads. */
export function buildCommandStatus(
  wallTimeSeconds: number | undefined,
  contextPercent: number | null | undefined,
): string {
  const time = typeof wallTimeSeconds === "number" ? `${wallTimeSeconds.toFixed(1)}s` : "unknown time";
  const context =
    typeof contextPercent === "number"
      ? `context ${Math.round(contextPercent)}% of window`
      : "context unknown (right after compaction)";
  return `[command took ${time}; ${context}]`;
}

/** Appends `addition` to the first text block, or adds one when there is none. */
function appendToText(content: { type: string; text?: string }[], addition: string): void {
  const textBlock = content.find((block) => block.type === "text");
  if (textBlock) {
    textBlock.text = `${textBlock.text ?? ""}${addition}`;
  } else {
    content.unshift({ type: "text", text: addition });
  }
}

/** Wraps a shell tool definition so every result carries the status line. */
function withStatusLine(
  definition: ReturnType<typeof createBashToolDefinition>,
  isEnabled: () => boolean,
): ReturnType<typeof createBashToolDefinition> {
  const inner = definition.execute.bind(definition);
  return {
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const result = await inner(toolCallId, params, signal, onUpdate, ctx);
      if (!isEnabled()) {
        return result;
      }
      const wallTimeSeconds = (result.structuredContent as { wall_time_seconds?: number } | undefined)
        ?.wall_time_seconds;
      appendToText(
        result.content as { type: string; text?: string }[],
        `\n\n${buildCommandStatus(wallTimeSeconds, ctx.getContextUsage()?.percent)}`,
      );
      return result;
    },
  };
}

export function registerShellTool(pi: ExtensionAPI, cwd: string, isEnabled: () => boolean = isFreehandEnabled): void {
  const definition = process.platform === "win32" ? createPowerShellToolDefinition(cwd) : createBashToolDefinition(cwd);
  pi.registerTool(withStatusLine(definition, isEnabled));
}
