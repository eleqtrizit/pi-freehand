import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import registerFreehand from "../extensions/index.ts";
import { applyMenuChoice, menuOptions } from "../src/enablement.ts";
import { platformShellTool } from "../src/shell.ts";

/**
 * Minimal ExtensionAPI capture: records tool registrations, commands, and
 * event handlers. Enablement state is module-level, so each test drives it
 * explicitly through the enablement API.
 */
function fakePi(
  activeTools: string[] = ["bash", "compact", "read", "edit", "write", "grep", "find", "ls", "web_search"],
) {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, (event?: unknown, ctx?: unknown) => unknown> = {};
  const commands: Record<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }> = {};
  let active: string[] | undefined;
  return {
    tools,
    handlers,
    commands,
    get activeTools() {
      return active;
    },
    api: {
      registerTool: (definition: ToolDefinition) => {
        tools.push(definition);
      },
      registerCommand: (
        name: string,
        options: { description: string; handler: (args: string, ctx: unknown) => Promise<void> },
      ) => {
        commands[name] = options;
      },
      getActiveTools: () => active ?? activeTools,
      setActiveTools: (names: string[]) => {
        active = names;
      },
      on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
        handlers[event] = handler;
      },
    } as unknown as Parameters<typeof registerFreehand>[0],
  };
}

function commandCtx(choice: string | undefined) {
  return {
    mode: "tui",
    ui: {
      select: vi.fn().mockResolvedValue(choice),
      notify: vi.fn(),
    },
  };
}

const [, enableSession, , disableSession] = menuOptions();

beforeEach(() => {
  applyMenuChoice(disableSession);
});

describe("registerFreehand enablement", () => {
  it("is inert by default: no freehand tools registered, pi's tool set untouched", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    expect(pi.tools).toEqual([]);
    await pi.handlers.session_start();
    expect(pi.activeTools).toEqual(
      expect.arrayContaining(["read", "edit", "write", "grep", "find", "ls", "web_search"]),
    );
    expect(pi.activeTools).not.toContain("compact");
  });

  it("leaves the prompt options untouched while disabled", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.handlers.session_start();
    const options = {
      promptGuidelines: ["Use the read tool to inspect files"],
      toolGuidelines: { bash: ["pi guideline"] },
      selectedTools: ["read", "bash"],
    };
    await pi.handlers.before_agent_start({ systemPromptOptions: options });
    expect(options.promptGuidelines).toEqual(["Use the read tool to inspect files"]);
    expect(options.toolGuidelines).toEqual({ bash: ["pi guideline"] });
  });

  it("replaces the prompt guidelines after a session-only enable", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.handlers.session_start();
    applyMenuChoice(enableSession);

    const options = {
      promptGuidelines: ["Use the read tool to inspect files"],
      toolGuidelines: { bash: ["pi guideline"] },
      selectedTools: ["bash", "compact"],
    };
    await pi.handlers.before_agent_start({ systemPromptOptions: options });
    expect(options.promptGuidelines.join("\n")).toContain("one shell tool");
    expect(options.promptGuidelines.join("\n")).not.toContain("read tool to inspect files");
    expect(options.promptGuidelines.join("\n")).toContain("[meter]");
    expect(options.toolGuidelines).toEqual({});
  });

  it("returns pi's default compaction from the hook while disabled", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    const result = await pi.handlers.session_before_compact({
      preparation: { messagesToSummarize: [], turnPrefixMessages: [] },
      signal: new AbortController().signal,
    });
    expect(result).toBeUndefined();
  });

  it("registers the /freehand menu command and a cancelled menu changes nothing", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    expect(pi.commands.freehand).toBeDefined();
    await pi.handlers.session_start();

    await pi.commands.freehand.handler("", commandCtx(undefined));
    expect(pi.tools).toEqual([]);
    expect(pi.activeTools).toEqual(
      expect.arrayContaining(["read", "edit", "write", "grep", "find", "ls", "web_search"]),
    );
  });

  it("/freehand with a session-only enable registers tools and applies the policy immediately", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.handlers.session_start();

    const ctx = commandCtx(enableSession);
    await pi.commands.freehand.handler("", ctx);
    expect(pi.tools.map((t) => t.name)).toEqual([platformShellTool(), "compact"]);
    expect(pi.activeTools).toEqual([platformShellTool(), "web_search", "compact"]);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("this session only"), "info");
  });

  it("keeps compact active after enable, disable, and re-enable in the same session", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.handlers.session_start();

    await pi.commands.freehand.handler("", commandCtx(enableSession));
    expect(pi.activeTools).toContain("compact");

    await pi.commands.freehand.handler("", commandCtx(disableSession));
    expect(pi.activeTools).not.toContain("compact");

    await pi.commands.freehand.handler("", commandCtx(enableSession));
    expect(pi.activeTools).toContain("compact");
    expect(pi.activeTools).not.toContain("read");
  });

  it("/freehand refuses the menu in non-interactive modes", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    const ctx = commandCtx(enableSession);
    ctx.mode = "print";
    await pi.commands.freehand.handler("", ctx);
    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("interactive session"), "warning");
  });
});
