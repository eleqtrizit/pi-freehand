import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import registerFreehand from "../extensions/index.ts";
import { platformShellTool } from "../src/shell.ts";

/** Minimal ExtensionAPI capture: records tool registrations and event handlers. */
function fakePi(
  activeTools: string[] = ["bash", "compact", "read", "edit", "write", "grep", "find", "ls", "web_search"],
) {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, (event?: unknown, ctx?: unknown) => unknown> = {};
  let active: string[] | undefined;
  return {
    tools,
    handlers,
    get activeTools() {
      return active;
    },
    api: {
      registerTool: (definition: ToolDefinition) => {
        tools.push(definition);
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        active = names;
      },
      on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
        handlers[event] = handler;
      },
    } as unknown as Parameters<typeof registerFreehand>[0],
  };
}

describe("registerFreehand", () => {
  it("session start disables the file tools but keeps the shell, compact, and other sources' tools", async () => {
    const pi = fakePi(["bash", "compact", "read", "edit", "write", "grep", "find", "ls", "powershell", "web_search"]);
    registerFreehand(pi.api);
    expect(pi.tools.map((t) => t.name)).toEqual([platformShellTool(), "compact"]);
    expect(pi.activeTools).toBeUndefined();
    await pi.handlers.session_start();
    const keepsPowershell = platformShellTool() === "powershell";
    expect(pi.activeTools).toEqual(
      keepsPowershell ? ["powershell", "compact", "web_search"] : ["bash", "compact", "web_search"],
    );
  });

  it("session start keeps the active set untouched when nothing is disabled", async () => {
    const pi = fakePi(["bash", "compact_backend", "mcp_fetch"]);
    registerFreehand(pi.api);
    await pi.handlers.session_start();
    expect(pi.activeTools).toEqual(["bash", "compact_backend", "mcp_fetch"]);
  });

  it("replaces pi's prompt guidelines with the tool-reality guidance and clears tool guidelines", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    const event = {
      systemPrompt: "pi system prompt",
      systemPromptOptions: {
        promptGuidelines: ["- Use the read tool to inspect files", "- Follow tool guidelines carefully"],
        toolGuidelines: {
          bash: ["You can inspect PI_* environment variables for current model and session details."],
        },
        selectedTools: ["bash", "compact"],
      },
    };
    await pi.handlers.before_agent_start(event, { cwd: "/tmp/work" });
    expect(event.systemPromptOptions.promptGuidelines.join("\n")).toContain("one shell tool");
    expect(event.systemPromptOptions.promptGuidelines.join("\n")).not.toContain("read tool");
    expect(event.systemPromptOptions.promptGuidelines.join("\n")).toContain("[meter]");
    expect(event.systemPromptOptions.toolGuidelines).toEqual({});
    expect(event.systemPrompt).toBe("pi system prompt");
  });
});
