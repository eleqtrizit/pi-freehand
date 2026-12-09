import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type {
  BashToolDetails,
  ContextUsage,
  ExtensionAPI,
  PowerShellToolDetails,
} from "@earendil-works/pi-coding-agent";
import { isFreehandEnabled } from "./enablement.ts";

export function platformShellTool(platform: NodeJS.Platform = process.platform): "bash" | "powershell" {
  return platform === "win32" ? "powershell" : "bash";
}

export function buildCommandStatus(
  wallTimeSeconds: number | undefined,
  contextUsage: ContextUsage | undefined,
): string {
  const time = typeof wallTimeSeconds === "number" ? `${wallTimeSeconds.toFixed(1)}s` : "unknown time";
  const context =
    contextUsage === undefined
      ? "context window unknown"
      : typeof contextUsage.percent === "number"
        ? `context ${Math.round(contextUsage.percent)}% of window`
        : "context unknown (right after compaction)";
  return `[command took ${time}; ${context}]`;
}

function insertStatusIntoText(text: string, status: string, details?: BashToolDetails | PowerShellToolDetails): string {
  const footerMarker = details?.fullOutputPath ?? details?.fullOutputError;
  if (details?.truncation?.truncated && footerMarker && text.endsWith("]")) {
    const footerStart = text.lastIndexOf("\n\n[");
    if (footerStart !== -1 && text.slice(footerStart).includes(footerMarker)) {
      return `${text.slice(0, footerStart)}\n\n${status}${text.slice(footerStart)}`;
    }
  }
  return text ? `${text}\n\n${status}` : status;
}

export function withStatusLineContent(
  content: (TextContent | ImageContent)[],
  status: string,
  details?: BashToolDetails | PowerShellToolDetails,
): (TextContent | ImageContent)[] {
  const textIndex = content.findIndex((block) => block.type === "text");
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
  return typeof value === "number" ? value : undefined;
}

export function registerShellStatusLine(
  pi: ExtensionAPI,
  isEnabled: () => boolean = isFreehandEnabled,
  shellName: "bash" | "powershell" = platformShellTool(),
): void {
  pi.on("tool_result", (event, ctx) => {
    if (!isEnabled() || event.toolName !== shellName) {
      return undefined;
    }
    const wallTimeSeconds = extractWallTimeSeconds(event.structuredContent);
    const status = buildCommandStatus(wallTimeSeconds, ctx.getContextUsage());
    const details = event.details as BashToolDetails | PowerShellToolDetails | undefined;
    const content = withStatusLineContent(event.content, status, details);
    return {
      content,
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });
}
