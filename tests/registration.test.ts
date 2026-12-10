import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionBeforeCompactEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import registerFreehand from "../extensions/index.ts";
import { menuOptions, projectSettingsPath } from "../src/enablement.ts";
import { platformShellTool } from "../src/shell.ts";

type EventHandler = (event?: unknown, ctx?: unknown) => unknown;

interface RegisteredToolStub {
  name: string;
  exposure?: string;
}

function fakePi(
  initialTools: string[] = ["bash", "powershell", "read", "edit", "write", "grep", "find", "ls", "web_search"],
  extraRegisteredTools: RegisteredToolStub[] = [],
) {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, EventHandler[]> = {};
  const commands: Record<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }> = {};
  const sendMessage = vi.fn();
  const setActiveToolsSpy = vi.fn((names: string[]) => {
    active = [...names];
  });
  let active: string[] = [...initialTools];
  const defaultSessionCtx = () => ({
    cwd: projectDir,
    isProjectTrusted: () => true,
  });

  async function emit(event: string, payload: unknown = {}, ctx?: unknown): Promise<unknown> {
    const resolvedCtx = ctx === undefined ? (event === "session_start" ? defaultSessionCtx() : {}) : ctx;
    let lastResult: unknown;
    for (const handler of handlers[event] ?? []) {
      const result = await handler(payload, resolvedCtx);
      if (result !== undefined) {
        lastResult = result;
      }
    }
    return lastResult;
  }

  return {
    tools,
    handlers,
    commands,
    sendMessage,
    setActiveToolsSpy,
    emit,
    get activeTools() {
      return active;
    },
    setActiveToolsDirect(names: string[]) {
      active = [...names];
    },
    addActiveTool(name: string) {
      active = [...active, name];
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
      getActiveTools: () => [...active],
      getAllTools: () => [
        ...initialTools.map((name) => ({ name, exposure: "direct" })),
        ...extraRegisteredTools,
        ...tools.map((definition) => ({ name: definition.name, exposure: definition.exposure ?? "direct" })),
      ],
      setActiveTools: setActiveToolsSpy,
      sendMessage,
      on: (event: string, handler: EventHandler) => {
        handlers[event] ??= [];
        handlers[event].push(handler);
      },
    } as unknown as ExtensionAPI,
  };
}

function commandCtx(choice: string | undefined, hasUI = true, options?: { cwd?: string; projectTrusted?: boolean }) {
  return {
    cwd: options?.cwd ?? projectDir,
    isProjectTrusted: () => options?.projectTrusted ?? true,
    mode: hasUI ? "tui" : "print",
    hasUI,
    ui: {
      select: vi.fn().mockResolvedValue(choice),
      notify: vi.fn(),
    },
  };
}

function fakeAssistant(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function compactEvent(signal = new AbortController().signal): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    reason: "manual",
    willRetry: false,
    signal,
    branchEntries: [],
    preparation: {
      firstKeptEntryId: "kept-1",
      messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "debug auth" }], timestamp: 1 }],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 5000,
      previousSummary: undefined,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    },
  };
}

const [enableFolder, enableSession, enableGlobal, disableFolder, disableSession, disableGlobal] = menuOptions();
let agentDir = "";
let projectDir = "";
const extraTempDirs: string[] = [];

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-freehand-reg-"));
  projectDir = mkdtempSync(join(tmpdir(), "pi-freehand-proj-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PATH", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (agentDir) {
    rmSync(agentDir, { recursive: true, force: true });
    agentDir = "";
  }
  if (projectDir) {
    rmSync(projectDir, { recursive: true, force: true });
    projectDir = "";
  }
  while (extraTempDirs.length > 0) {
    const dir = extraTempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("registerFreehand enablement and policy", () => {
  it("is completely inert by default: registers no tools and never calls setActiveTools", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    expect(pi.tools).toEqual([]);

    await pi.emit("session_start", { type: "session_start", reason: "startup" });
    expect(pi.setActiveToolsSpy).not.toHaveBeenCalled();
    expect(pi.activeTools).toEqual(
      expect.arrayContaining(["bash", "powershell", "read", "edit", "write", "grep", "find", "ls", "web_search"]),
    );
    expect(pi.activeTools).not.toContain("compact");
  });

  it("activates automatically on startup when settings.json has freehand.enabled === true", async () => {
    writeFileSync(join(agentDir, "settings.json"), '{"freehand": {"enabled": true}}\n', "utf8");
    const pi = fakePi();
    registerFreehand(pi.api);
    expect(pi.tools.map((t) => t.name)).toEqual(["compact"]);

    await pi.emit("session_start", { type: "session_start", reason: "startup" });
    expect(pi.activeTools).toEqual([platformShellTool(), "web_search", "compact"]);
  });

  it("isolates session-only enablement across fresh instances (/new, /resume, /fork)", async () => {
    const first = fakePi();
    registerFreehand(first.api);
    await first.emit("session_start", { type: "session_start", reason: "startup" });
    await first.commands.freehand.handler("", commandCtx(enableSession));
    expect(first.activeTools).toContain("compact");

    const second = fakePi();
    registerFreehand(second.api);
    expect(second.tools).toEqual([]);
    await second.emit("session_start", { type: "session_start", reason: "new" });
    expect(second.setActiveToolsSpy).not.toHaveBeenCalled();
    expect(second.activeTools).not.toContain("compact");
  });

  it("leaves prompt options untouched while disabled", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.emit("session_start");
    const options = {
      promptGuidelines: ["Use the read tool to inspect files"],
      toolGuidelines: { bash: ["pi guideline"], web_search: ["mcp guideline"] },
      sections: {} as Record<string, string>,
      selectedTools: ["read", "bash"],
    };
    await pi.emit("before_agent_start", { systemPromptOptions: options });
    expect(options.promptGuidelines).toEqual(["Use the read tool to inspect files"]);
    expect(options.toolGuidelines).toEqual({ bash: ["pi guideline"], web_search: ["mcp guideline"] });
    expect(options.sections).toEqual({});
  });

  it("appends prompt guidelines, preserves earlier extensions' promptGuidelines, suppresses all built-in toolGuidelines across turns, includes detected CLIs, and preserves MCP toolGuidelines", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "pi-freehand-bin-"));
    extraTempDirs.push(binDir);
    const rgBin = join(binDir, process.platform === "win32" ? "rg.cmd" : "rg");
    writeFileSync(rgBin, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
    if (process.platform !== "win32") {
      chmodSync(rgBin, 0o755);
    }
    vi.stubEnv("PATH", binDir);

    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.emit("session_start");
    await pi.commands.freehand.handler("", commandCtx(enableSession));

    const baseToolGuidelines: Record<string, string[]> = {
      bash: ["pi bash rule"],
      powershell: ["pi ps rule"],
      read: ["pi read rule"],
      edit: ["pi edit rule"],
      write: ["pi write rule"],
      grep: ["pi grep rule"],
      find: ["pi find rule"],
      ls: ["pi ls rule"],
      web_search: ["mcp guideline"],
    };
    const options = {
      promptGuidelines: ["Earlier extension rule"],
      toolGuidelines: { ...baseToolGuidelines },
      sections: {} as Record<string, string>,
      selectedTools: [platformShellTool(), "compact"],
    };
    await pi.emit("before_agent_start", { systemPromptOptions: options });

    expect(options.promptGuidelines[0]).toBe("Earlier extension rule");
    expect(options.promptGuidelines.join("\n")).toContain("one shell tool");
    expect(options.promptGuidelines.join("\n")).toContain("ripgrep (rg)");
    expect(options.promptGuidelines.join("\n")).toContain("[meter]");
    expect(options.sections["file-editing"]).toContain("## File Reading and Editing");
    expect(options.sections["file-editing"]).toContain("[file changes]");
    expect(options.sections["file-editing"]).not.toContain("difflib.unified_diff");
    expect(options.sections["file-editing"]).not.toContain("read-image");

    const optionsWithReadImage = {
      promptGuidelines: [],
      toolGuidelines: { ...baseToolGuidelines },
      sections: {} as Record<string, string>,
      selectedTools: [platformShellTool(), "compact", "read-image"],
    };
    await pi.emit("before_agent_start", { systemPromptOptions: optionsWithReadImage });
    expect(optionsWithReadImage.sections["file-editing"]).toContain(
      "Never call `read-image` on source code or text files; it is for images only.",
    );

    const nextTurnToolGuidelines = { ...baseToolGuidelines, ...options.toolGuidelines };
    for (const managed of ["bash", "powershell", "read", "edit", "write", "grep", "find", "ls"]) {
      expect(nextTurnToolGuidelines[managed]).toEqual([]);
    }
    expect(nextTurnToolGuidelines.web_search).toEqual(["mcp guideline"]);
  });

  it("injects a pi-freehand section when customPrompt (SYSTEM.md) is set without touching promptGuidelines or toolGuidelines", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.emit("session_start");
    await pi.commands.freehand.handler("", commandCtx(enableSession));

    const options = {
      customPrompt: "Custom system prompt from SYSTEM.md",
      promptGuidelines: ["existing"],
      toolGuidelines: { bash: ["pi bash rule"] },
      sections: {} as Record<string, string>,
      selectedTools: [platformShellTool(), "compact"],
    };
    await pi.emit("before_agent_start", { systemPromptOptions: options });
    expect(options.sections["pi-freehand"]).toContain("one shell tool");
    expect(options.sections["pi-freehand"]).toContain("[meter]");
    expect(options.sections["file-editing"]).toContain("## File Reading and Editing");
    expect(options.promptGuidelines).toEqual(["existing"]);
    expect(options.toolGuidelines).toEqual({ bash: ["pi bash rule"] });
  });

  it("ensures the platform shell is activated even if absent from pi's initial active tools", async () => {
    const pi = fakePi(["read", "edit", "write", "web_search"]);
    registerFreehand(pi.api);
    await pi.emit("session_start");

    await pi.commands.freehand.handler("", commandCtx(enableSession));
    expect(pi.activeTools).toEqual(["web_search", platformShellTool(), "compact"]);

    await pi.commands.freehand.handler("", commandCtx(disableSession));
    expect(pi.activeTools).toEqual(expect.arrayContaining(["web_search", "read", "edit", "write"]));
    expect(pi.activeTools).not.toContain(platformShellTool());
    expect(pi.activeTools).not.toContain("compact");
  });

  it("preserves late-registered MCP tools across mid-session enable and disable", async () => {
    const pi = fakePi(["bash", "powershell", "read", "edit", "write"]);
    registerFreehand(pi.api);
    await pi.emit("session_start");

    await pi.commands.freehand.handler("", commandCtx(enableSession));
    pi.addActiveTool("mcp__docs__search");

    await pi.commands.freehand.handler("", commandCtx(disableSession));
    expect(pi.activeTools).toContain("mcp__docs__search");
    expect(pi.activeTools).toEqual(expect.arrayContaining(["read", "edit", "write"]));
    expect(pi.activeTools).not.toContain("compact");

    await pi.commands.freehand.handler("", commandCtx(enableSession));
    expect(pi.activeTools).toContain("mcp__docs__search");
    expect(pi.activeTools).toContain("compact");
    expect(pi.activeTools).not.toContain("read");
    expect(pi.tools).toHaveLength(1);
  });

  it("restores removed built-in tools on session_shutdown(reload) so /reload preserves tools across both session and permanent modes", async () => {
    const shell = platformShellTool();
    const piSession = fakePi([shell, "read", "edit", "write", "web_search"]);
    registerFreehand(piSession.api);
    await piSession.emit("session_start", { type: "session_start", reason: "startup" });
    await piSession.commands.freehand.handler("", commandCtx(enableSession));
    expect(piSession.activeTools).toEqual([shell, "web_search", "compact"]);

    await piSession.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
    expect(piSession.activeTools).toEqual([shell, "web_search", "compact"]);

    await piSession.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    expect(piSession.activeTools).toEqual(expect.arrayContaining([shell, "read", "edit", "write", "web_search"]));
    expect(piSession.activeTools).not.toContain("compact");

    const piAfterReloadDisabled = fakePi(piSession.activeTools);
    registerFreehand(piAfterReloadDisabled.api);
    await piAfterReloadDisabled.emit("session_start", { type: "session_start", reason: "reload" });
    await piAfterReloadDisabled.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    expect(piAfterReloadDisabled.setActiveToolsSpy).not.toHaveBeenCalled();
    expect(piAfterReloadDisabled.activeTools).toEqual(
      expect.arrayContaining([shell, "read", "edit", "write", "web_search"]),
    );

    writeFileSync(join(agentDir, "settings.json"), '{"freehand": {"enabled": true}}\n', "utf8");
    const piPerm = fakePi([shell, "read", "edit", "write"]);
    registerFreehand(piPerm.api);
    await piPerm.emit("session_start", { type: "session_start", reason: "startup" });
    await piPerm.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });

    const piAfterReloadPerm = fakePi(piPerm.activeTools);
    registerFreehand(piAfterReloadPerm.api);
    await piAfterReloadPerm.emit("session_start", { type: "session_start", reason: "reload" });
    expect(piAfterReloadPerm.activeTools).toEqual([shell, "compact"]);

    await piAfterReloadPerm.commands.freehand.handler("", commandCtx(disableSession));
    expect(piAfterReloadPerm.activeTools).toEqual(expect.arrayContaining(["read", "edit", "write"]));
    expect(piAfterReloadPerm.activeTools).not.toContain("compact");
  });

  it("re-syncs active tools on session_tree navigation, tracks newly seen disabled tools and shell additions, and handles disabled trees", async () => {
    const shell = platformShellTool();
    const pi = fakePi([shell, "read", "edit", "write", "web_search"]);
    registerFreehand(pi.api);
    await pi.emit("session_start", { type: "session_start", reason: "startup" });
    await pi.commands.freehand.handler("", commandCtx(enableSession));

    pi.setActiveToolsDirect(["read", "grep", "find", "web_search"]);
    await pi.emit("session_tree", { type: "session_tree", newLeafId: "leaf-1", oldLeafId: "leaf-2" });
    expect(pi.activeTools).toEqual(["web_search", shell, "compact"]);

    await pi.commands.freehand.handler("", commandCtx(disableSession));
    expect(pi.activeTools).toEqual(expect.arrayContaining(["read", "edit", "write", "grep", "find", "web_search"]));
    expect(pi.activeTools).not.toContain(shell);
    expect(pi.activeTools).not.toContain("compact");

    pi.setActiveToolsDirect([shell, "web_search", "compact"]);
    await pi.emit("session_tree", { type: "session_tree", newLeafId: "leaf-2", oldLeafId: "leaf-1" });
    expect(pi.activeTools).toEqual([shell, "web_search"]);
  });

  it("restores removed tools while preserving custom tools on a subsequent disabled session_start", async () => {
    const pi = fakePi(["bash", "read", "edit", "write"]);
    registerFreehand(pi.api);
    await pi.emit("session_start", { type: "session_start", reason: "startup" });
    await pi.commands.freehand.handler("", commandCtx(enableSession));

    pi.setActiveToolsSpy.mockClear();
    pi.addActiveTool("custom_tool");
    await pi.emit("session_start", { type: "session_start", reason: "new" });
    expect(pi.activeTools).toEqual(expect.arrayContaining(["bash", "read", "edit", "write", "custom_tool"]));
    expect(pi.activeTools).not.toContain("compact");
  });

  it("allows /freehand when hasUI is true (including RPC) and blocks when hasUI is false", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.emit("session_start");

    const headlessCtx = commandCtx(enableSession, false);
    await pi.commands.freehand.handler("", headlessCtx);
    expect(headlessCtx.ui.select).not.toHaveBeenCalled();
    expect(headlessCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("interactive session"), "warning");

    const rpcCtx = { ...commandCtx(enableSession, true), mode: "rpc" };
    await pi.commands.freehand.handler("", rpcCtx);
    expect(rpcCtx.ui.select).toHaveBeenCalledTimes(1);
    expect(pi.activeTools).toContain("compact");
  });

  it("reports settings write failures cleanly from /freehand", async () => {
    writeFileSync(join(agentDir, "settings.json"), "{ invalid json", "utf8");
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.emit("session_start");

    const ctx = commandCtx(enableGlobal, true);
    await pi.commands.freehand.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("pi-freehand:"), "error");
    expect(pi.tools).toEqual([]);
  });

  it("activates registered codemode when enabled, restores it on disable and reload, and preserves already-active codemode", async () => {
    const shell = platformShellTool();
    const pi = fakePi([shell, "read", "edit", "write", "web_search"], [{ name: "codemode", exposure: "model-only" }]);
    registerFreehand(pi.api);
    await pi.emit("session_start", { type: "session_start", reason: "startup" });
    expect(pi.activeTools).not.toContain("codemode");

    await pi.commands.freehand.handler("", commandCtx(enableSession));
    expect(pi.activeTools).toEqual([shell, "web_search", "compact", "codemode"]);

    pi.setActiveToolsDirect([shell, "read", "web_search"]);
    await pi.emit("session_tree", { type: "session_tree", newLeafId: "leaf-1", oldLeafId: "leaf-2" });
    expect(pi.activeTools).toEqual([shell, "web_search", "compact", "codemode"]);

    await pi.commands.freehand.handler("", commandCtx(disableSession));
    expect(pi.activeTools).toEqual(expect.arrayContaining([shell, "read", "edit", "write", "web_search"]));
    expect(pi.activeTools).not.toContain("codemode");
    expect(pi.activeTools).not.toContain("compact");

    await pi.commands.freehand.handler("", commandCtx(enableSession));
    expect(pi.activeTools).toContain("codemode");
    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    expect(pi.activeTools).not.toContain("codemode");

    const piPreActive = fakePi([shell, "read", "edit", "write", "codemode"]);
    registerFreehand(piPreActive.api);
    await piPreActive.emit("session_start", { type: "session_start", reason: "startup" });
    await piPreActive.commands.freehand.handler("", commandCtx(enableSession));
    expect(piPreActive.activeTools).toEqual([shell, "codemode", "compact"]);
    await piPreActive.commands.freehand.handler("", commandCtx(disableSession));
    expect(piPreActive.activeTools).toContain("codemode");

    const piHidden = fakePi([shell, "read"], [{ name: "codemode", exposure: "hidden" }]);
    registerFreehand(piHidden.api);
    await piHidden.emit("session_start", { type: "session_start", reason: "startup" });
    await piHidden.commands.freehand.handler("", commandCtx(enableSession));
    expect(piHidden.activeTools).not.toContain("codemode");
  });

  it("supports per-folder ./.pi/settings.json enablement, overrides global settings, and respects project trust", async () => {
    const shell = platformShellTool();
    const folderSettings = projectSettingsPath(projectDir);
    const pi = fakePi([shell, "read", "edit", "write"]);
    registerFreehand(pi.api);
    await pi.emit("session_start", { type: "session_start", reason: "startup" });

    const folderOnCtx = commandCtx(enableFolder, true);
    await pi.commands.freehand.handler("", folderOnCtx);
    expect(folderOnCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("./.pi/settings.json"), "info");
    expect(JSON.parse(readFileSync(folderSettings, "utf8"))).toEqual({ freehand: { enabled: true } });
    expect(pi.activeTools).toEqual([shell, "compact"]);

    const freshTrusted = fakePi([shell, "read", "edit", "write"]);
    registerFreehand(freshTrusted.api);
    await freshTrusted.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      { cwd: projectDir, isProjectTrusted: () => true },
    );
    expect(freshTrusted.activeTools).toEqual([shell, "compact"]);

    const freshUntrusted = fakePi([shell, "read", "edit", "write"]);
    registerFreehand(freshUntrusted.api);
    await freshUntrusted.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      { cwd: projectDir, isProjectTrusted: () => false },
    );
    expect(freshUntrusted.setActiveToolsSpy).not.toHaveBeenCalled();
    expect(freshUntrusted.activeTools).toEqual([shell, "read", "edit", "write"]);

    writeFileSync(join(agentDir, "settings.json"), '{"freehand": {"enabled": true}}\n', "utf8");
    const folderOffCtx = commandCtx(disableFolder, true);
    await pi.commands.freehand.handler("", folderOffCtx);
    expect(JSON.parse(readFileSync(folderSettings, "utf8"))).toEqual({ freehand: { enabled: false } });

    const globalOnFolderOff = fakePi([shell, "read", "edit", "write"]);
    registerFreehand(globalOnFolderOff.api);
    await globalOnFolderOff.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      { cwd: projectDir, isProjectTrusted: () => true },
    );
    expect(globalOnFolderOff.activeTools).toEqual([shell, "read", "edit", "write"]);
    expect(globalOnFolderOff.activeTools).not.toContain("compact");

    const otherFolder = mkdtempSync(join(tmpdir(), "pi-freehand-other-"));
    extraTempDirs.push(otherFolder);
    mkdirSync(join(otherFolder, ".pi"), { recursive: true });
    writeFileSync(join(otherFolder, ".pi", "settings.json"), '{"compaction": {"keepRecentTokens": 1}}\n', "utf8");
    const fallbackGlobal = fakePi([shell, "read", "edit", "write"]);
    registerFreehand(fallbackGlobal.api);
    await fallbackGlobal.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      { cwd: otherFolder, isProjectTrusted: () => true },
    );
    expect(fallbackGlobal.activeTools).toEqual([shell, "compact"]);
  });

  it("handles /freehand cancellation, permanent enable/disable, and silences wired hooks after mid-session disable", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.emit("session_start");

    const cancelCtx = commandCtx(undefined, true);
    await pi.commands.freehand.handler("", cancelCtx);
    expect(cancelCtx.ui.notify).not.toHaveBeenCalled();
    expect(pi.setActiveToolsSpy).not.toHaveBeenCalled();

    const permOnCtx = commandCtx(enableGlobal, true);
    await pi.commands.freehand.handler("", permOnCtx);
    expect(permOnCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("enabled permanently globally"), "info");
    expect(pi.activeTools).toContain("compact");

    const shellEvent = {
      type: "tool_result",
      toolName: platformShellTool(),
      toolCallId: "call-1",
      input: { command: "echo hi" },
      content: [{ type: "text", text: "hi" }],
      details: undefined,
      structuredContent: { wall_time_seconds: 0.5 },
      isError: false,
    };
    const shellCtx = { getContextUsage: () => ({ tokens: 50, contextWindow: 100, percent: 50 }) };
    const activeShellResult = (await pi.emit("tool_result", shellEvent, shellCtx)) as
      | { content?: Array<{ text?: string }> }
      | undefined;
    expect(activeShellResult?.content?.[0]?.text).toContain("[command took 0.5s; context 50% of window]");

    await pi.emit("turn_end", { message: fakeAssistant("done") }, { model: undefined });
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, shellCtx);
    const activeStartResult = (await pi.emit(
      "before_agent_start",
      {
        systemPromptOptions: {
          promptGuidelines: [],
          toolGuidelines: {},
          sections: {},
          selectedTools: [platformShellTool(), "compact"],
        },
      },
      shellCtx,
    )) as { message?: { customType?: string; content?: string } } | undefined;
    expect(activeStartResult?.message?.customType).toBe("pi-freehand-meter");
    expect(activeStartResult?.message?.content).toContain("50 / 100 tokens");

    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, shellCtx);
    const permOffCtx = commandCtx(disableGlobal, true);
    await pi.commands.freehand.handler("", permOffCtx);
    expect(permOffCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("disabled permanently globally"), "info");

    expect(await pi.emit("tool_result", shellEvent, shellCtx)).toBeUndefined();
    const disabledOptions = {
      promptGuidelines: ["keep me"],
      toolGuidelines: { bash: ["keep bash"] },
      sections: {} as Record<string, string>,
      selectedTools: ["bash", "read"],
    };
    expect(await pi.emit("before_agent_start", { systemPromptOptions: disabledOptions }, shellCtx)).toBeUndefined();
    expect(disabledOptions.promptGuidelines).toEqual(["keep me"]);
    expect(disabledOptions.toolGuidelines).toEqual({ bash: ["keep bash"] });
    expect(await pi.emit("session_before_compact", compactEvent(), { ui: { notify: vi.fn() } })).toBeUndefined();
  });

  it("skips the pre-compaction meter when compact succeeds and keeps it if compact fails", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.emit("session_start");
    await pi.commands.freehand.handler("", commandCtx(enableSession));

    const compactTool = pi.tools.find((t) => t.name === "compact");
    if (!compactTool) {
      throw new Error("compact tool missing");
    }
    await compactTool.execute("call-1", {}, undefined, undefined, {} as never);

    const ctxUsage = { tokens: 85_000, contextWindow: 100_000, percent: 85 };
    const compactSucceeds = vi.fn((options: { onComplete?: () => void }) => {
      void pi.emit("session_compact", { type: "session_compact", compactionEntry: {} }, {}).then(() => {
        options.onComplete?.();
      });
    });
    await pi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      {
        compact: compactSucceeds,
        getContextUsage: () => ctxUsage,
        ui: { notify: vi.fn() },
      },
    );

    expect(compactSucceeds).toHaveBeenCalledTimes(1);
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendMessage.mock.calls[0][0].customType).toBe("pi-freehand-compaction-done");
    const continuationStart = await pi.emit(
      "before_agent_start",
      {
        systemPromptOptions: {
          promptGuidelines: [],
          toolGuidelines: {},
          sections: {},
          selectedTools: [platformShellTool(), "compact"],
        },
      },
      { getContextUsage: () => ctxUsage },
    );
    expect(continuationStart).toBeUndefined();

    await compactTool.execute("call-2", {}, undefined, undefined, {} as never);
    const compactFails = vi.fn((options: { onError?: (err: Error) => void }) => {
      options.onError?.(new Error("Nothing to compact (session too small)"));
    });
    await pi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      {
        compact: compactFails,
        getContextUsage: () => ctxUsage,
        ui: { notify: vi.fn() },
      },
    );
    const nextTurnStart = (await pi.emit(
      "before_agent_start",
      {
        systemPromptOptions: {
          promptGuidelines: [],
          toolGuidelines: {},
          sections: {},
          selectedTools: [platformShellTool(), "compact"],
        },
      },
      { getContextUsage: () => ctxUsage },
    )) as { message?: { customType?: string } } | undefined;
    expect(nextTurnStart?.message?.customType).toBe("pi-freehand-meter");
  });

  it("runs model-authored compaction via streamSimple with non-cached unique sessions and handles failures/aborts", async () => {
    const pi = fakePi();
    registerFreehand(pi.api);
    await pi.emit("session_start");

    expect(await pi.emit("session_before_compact", compactEvent(), { ui: { notify: vi.fn() } })).toBeUndefined();

    await pi.commands.freehand.handler("", commandCtx(enableSession));

    const streamSimple = vi
      .fn()
      .mockReturnValueOnce({ result: async () => fakeAssistant("CUSTOM INSTRUCTIONS") })
      .mockReturnValueOnce({ result: async () => fakeAssistant("MODEL SUMMARY") });
    const notify = vi.fn();
    const event = compactEvent();
    const okResult = (await pi.emit("session_before_compact", event, {
      model: { provider: "anthropic", id: "virtual-router" },
      modelRegistry: { streamSimple },
      ui: { notify },
    })) as { compaction?: { summary?: string } } | undefined;

    expect(streamSimple).toHaveBeenCalledTimes(2);
    const [, firstPayload, firstOptions] = streamSimple.mock.calls[0];
    const [, secondPayload, secondOptions] = streamSimple.mock.calls[1];
    expect(firstPayload.messages[0].content[0].text).toContain("debug auth");
    expect(secondPayload.messages[0].content[0].text).toContain("CUSTOM INSTRUCTIONS");
    expect(firstOptions.cacheRetention).toBe("none");
    expect(secondOptions.cacheRetention).toBe("none");
    expect(firstOptions.signal).toBe(event.signal);
    expect(secondOptions.signal).toBe(event.signal);
    expect(typeof firstOptions.sessionId).toBe("string");
    expect(typeof secondOptions.sessionId).toBe("string");
    expect(firstOptions.sessionId).not.toBe(secondOptions.sessionId);
    expect(okResult?.compaction?.summary).toBe("MODEL SUMMARY");
    expect(JSON.stringify(okResult)).not.toContain("CUSTOM INSTRUCTIONS");
    expect(notify).not.toHaveBeenCalled();

    const failStageBStream = vi
      .fn()
      .mockReturnValueOnce({ result: async () => fakeAssistant("SECRET STAGE A PROMPT") })
      .mockReturnValueOnce({
        result: async () => {
          throw new Error("stage b failed");
        },
      });
    const failStageBNotify = vi.fn();
    expect(
      await pi.emit("session_before_compact", compactEvent(), {
        model: { provider: "anthropic", id: "test-model" },
        modelRegistry: { streamSimple: failStageBStream },
        ui: { notify: failStageBNotify },
      }),
    ).toBeUndefined();
    expect(failStageBNotify).toHaveBeenCalledWith(expect.stringContaining("stage b failed"), "warning");
    expect(failStageBNotify.mock.calls[0][0]).not.toContain("SECRET STAGE A PROMPT");

    const noModelNotify = vi.fn();
    expect(
      await pi.emit("session_before_compact", compactEvent(), {
        model: undefined,
        modelRegistry: { streamSimple },
        ui: { notify: noModelNotify },
      }),
    ).toBeUndefined();
    expect(noModelNotify).toHaveBeenCalledWith(expect.stringContaining("No model selected"), "warning");

    const abortedController = new AbortController();
    abortedController.abort();
    const abortNotify = vi.fn();
    expect(
      await pi.emit("session_before_compact", compactEvent(abortedController.signal), {
        model: undefined,
        modelRegistry: { streamSimple },
        ui: { notify: abortNotify },
      }),
    ).toEqual({ cancel: true });
    expect(abortNotify).not.toHaveBeenCalled();

    const midAbortController = new AbortController();
    const throwingStream = vi.fn(() => {
      midAbortController.abort();
      throw new Error("aborted stream");
    });
    const midAbortNotify = vi.fn();
    expect(
      await pi.emit("session_before_compact", compactEvent(midAbortController.signal), {
        model: { provider: "anthropic", id: "test-model" },
        modelRegistry: { streamSimple: throwingStream },
        ui: { notify: midAbortNotify },
      }),
    ).toEqual({ cancel: true });
    expect(midAbortNotify).not.toHaveBeenCalled();
  });
});
