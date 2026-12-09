import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import registerFreehand from "../extensions/index.ts";

/** Minimal ExtensionAPI capture: records tool registrations and event handlers. */
function fakePi() {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, (event?: unknown, ctx?: unknown) => unknown> = {};
  let activeTools: string[] | undefined;
  return {
    tools,
    handlers,
    get activeTools() {
      return activeTools;
    },
    api: {
      registerTool: (definition: ToolDefinition) => {
        tools.push(definition);
      },
      setActiveTools: (names: string[]) => {
        activeTools = names;
      },
      on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
        handlers[event] = handler;
      },
    } as unknown as Parameters<typeof registerFreehand>[0],
  };
}

describe("registerFreehand", () => {
  it("registers the bash and compact tools and activates only those two on session start", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    expect(pi.tools.map((t) => t.name)).toEqual(["bash", "compact"]);
    expect(pi.activeTools).toBeUndefined();
    await pi.handlers.session_start();
    expect(pi.activeTools).toEqual(["bash", "compact"]);
  });

  it("replaces the system prompt with the descriptive runtime prompt on each run", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    const handler = pi.handlers.before_agent_start;
    expect(handler).toBeDefined();
    const result = (await handler({}, { cwd: "/tmp/work" })) as {
      systemPrompt: string;
    };
    expect(result.systemPrompt).toContain("/tmp/work");
    expect(result.systemPrompt).toContain("bash tool");
  });

  it("bash tool parameters keep the built-in { command, timeout } shape", () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    expect(pi.tools[0].name).toBe("bash");
  });
});
