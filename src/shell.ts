import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  type BashToolDetails,
  type ContextUsage,
  type ExtensionAPI,
  isBashToolResult,
  isPowerShellToolResult,
  type PowerShellToolDetails,
} from "@earendil-works/pi-coding-agent";
import { createFileChangeTracker } from "./file-changes.ts";

export function platformShellTool(platform: NodeJS.Platform = process.platform): "bash" | "powershell" {
  return platform === "win32" ? "powershell" : "bash";
}

function formatContextStatus(contextUsage: ContextUsage | undefined): string {
  if (contextUsage === undefined || !Number.isFinite(contextUsage.contextWindow) || !(contextUsage.contextWindow > 0)) {
    return "context window unknown";
  }
  if (typeof contextUsage.percent === "number" && Number.isFinite(contextUsage.percent)) {
    return `context ${Math.round(contextUsage.percent)}% of window`;
  }
  if (typeof contextUsage.tokens === "number" && Number.isFinite(contextUsage.tokens)) {
    return `context ${Math.round((contextUsage.tokens / contextUsage.contextWindow) * 100)}% of window`;
  }
  return "context unknown (right after compaction)";
}

export function buildCommandStatus(
  wallTimeSeconds: number | undefined,
  contextUsage: ContextUsage | undefined,
): string {
  const time =
    typeof wallTimeSeconds === "number" && Number.isFinite(wallTimeSeconds) && wallTimeSeconds >= 0
      ? `${wallTimeSeconds.toFixed(1)}s`
      : "unknown time";
  return `[command took ${time}; ${formatContextStatus(contextUsage)}]`;
}

function insertStatusIntoText(text: string, status: string, details?: BashToolDetails | PowerShellToolDetails): string {
  const footerMarker = details?.fullOutputPath ?? details?.fullOutputError;
  if (details?.truncation?.truncated && footerMarker && text.endsWith("]")) {
    const footerStart = text.lastIndexOf("\n\n[");
    if (footerStart !== -1 && text.slice(footerStart).includes(footerMarker)) {
      if (footerStart === 0) {
        return `${status}${text}`;
      }
      return `${text.slice(0, footerStart)}\n\n${status}${text.slice(footerStart)}`;
    }
  }
  return text ? `${text}\n\n${status}` : status;
}

function lastTextBlockIndex(content: (TextContent | ImageContent)[]): number {
  for (let index = content.length - 1; index >= 0; index -= 1) {
    if (content[index]?.type === "text") {
      return index;
    }
  }
  return -1;
}

export function withStatusLineContent(
  content: (TextContent | ImageContent)[],
  status: string,
  details?: BashToolDetails | PowerShellToolDetails,
): (TextContent | ImageContent)[] {
  const textIndex = lastTextBlockIndex(content);
  if (textIndex === -1) {
    return [{ type: "text", text: status }, ...content];
  }
  return content.map((block, index) => {
    if (index !== textIndex || block.type !== "text") {
      return block;
    }
    return { ...block, text: insertStatusIntoText(block.text ?? "", status, details) };
  });
}

function extractWallTimeSeconds(structuredContent: unknown): number | undefined {
  if (typeof structuredContent !== "object" || structuredContent === null || Array.isArray(structuredContent)) {
    return undefined;
  }
  const value = (structuredContent as { wall_time_seconds?: unknown }).wall_time_seconds;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function registerShellStatusLine(
  pi: ExtensionAPI,
  isEnabled: () => boolean,
  shellName: "bash" | "powershell" = platformShellTool(),
): void {
  const tracker = createFileChangeTracker();

  pi.on("session_start", () => {
    tracker.reset();
  });

  pi.on("tool_call", (event, ctx) => {
    if (!isEnabled() || event.parentToolCallId !== undefined || event.toolName !== shellName) {
      return undefined;
    }
    if (typeof ctx.cwd === "string" && ctx.cwd.length > 0) {
      tracker.captureBefore(event.toolCallId, ctx.cwd);
    }
    return undefined;
  });

  pi.on("tool_result", (event, ctx) => {
    if (!isEnabled() || event.parentToolCallId !== undefined) {
      return undefined;
    }
    const isTargetShell =
      (shellName === "bash" && isBashToolResult(event)) ||
      (shellName === "powershell" && isPowerShellToolResult(event));
    if (!isTargetShell) {
      return undefined;
    }
    const wallTimeSeconds = extractWallTimeSeconds(event.structuredContent);
    const status = buildCommandStatus(wallTimeSeconds, ctx.getContextUsage());
    const fileChanges =
      typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? tracker.diffAfter(event.toolCallId, ctx.cwd) : undefined;
    const suffix = fileChanges ? `${fileChanges}\n\n${status}` : status;
    const content = withStatusLineContent(event.content, suffix, event.details);
    return {
      content,
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });
}
