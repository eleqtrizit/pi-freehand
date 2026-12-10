import type { TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerCompactTool } from "../src/compact-tool.ts";

type EventHandler = (event?: unknown, ctx?: unknown) => unknown;

function fakePi() {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, EventHandler[]> = {};
  const sendMessage = vi.fn();
  const api = {
    registerTool: (definition: ToolDefinition) => {
      tools.push(definition);
    },
    on: (event: string, handler: EventHandler) => {
      handlers[event] ??= [];
      handlers[event].push(handler);
    },
    sendMessage,
  } as unknown as ExtensionAPI;

  async function emit(event: string, payload: unknown = {}, ctx: unknown = {}): Promise<void> {
    for (const handler of handlers[event] ?? []) {
      await handler(payload, ctx);
    }
  }

  return { api, tools, emit, sendMessage };
}

interface CompactCallbacks {
  onComplete?: () => void;
  onError?: (error: Error) => void;
}

function fakeAgentCtx(mode: "tui" | "rpc" | "print" = "rpc") {
  let script: (options: CompactCallbacks) => void = () => {};
  const compact = vi.fn((options: CompactCallbacks) => {
    script(options);
  });
  const notify = vi.fn();
  return {
    mode,
    compact,
    notify,
    ui: { notify },
    onCompact(handler: (options: CompactCallbacks) => void) {
      script = handler;
    },
    completeNextCompact() {
      script = (options) => options.onComplete?.();
    },
    failNextCompact(message: string) {
      script = (options) => options.onError?.(new Error(message));
    },
  };
}

function compactToolOf(tools: ToolDefinition[]): ToolDefinition {
  const tool = tools.find((t) => t.name === "compact");
  if (!tool) {
    throw new Error("compact tool not registered");
  }
  return tool;
}

async function callCompactTool(pi: ReturnType<typeof fakePi>) {
  const tool = compactToolOf(pi.tools);
  return await tool.execute("call-1", {}, undefined, undefined, {} as ExtensionToolContext);
}

describe("registerCompactTool", () => {
  it("registers a parameter-free model-only compact tool with defaultActive false", () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const tool = compactToolOf(pi.tools);
    expect(tool.name).toBe("compact");
    expect(tool.defaultActive).toBe(false);
    expect(tool.exposure).toBe("model-only");
    const schema = tool.parameters as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toEqual([]);
  });

  it("execute() schedules compaction when enabled and isolates state per instance", async () => {
    const piA = fakePi();
    const piB = fakePi();
    const controllerA = registerCompactTool(piA.api, () => true);
    const controllerB = registerCompactTool(piB.api, () => true);

    const result = await callCompactTool(piA);
    const text = (result.content[0] as TextContent).text;

    expect(controllerA.isCompactRequested()).toBe(true);
    expect(controllerB.isCompactRequested()).toBe(false);
    expect(text).toContain("Compaction scheduled");
  });

  it("execute() refuses to schedule compaction while disabled", async () => {
    const pi = fakePi();
    const controller = registerCompactTool(pi.api, () => false);

    const result = await callCompactTool(pi);
    const text = (result.content[0] as TextContent).text;

    expect(controller.isCompactRequested()).toBe(false);
    expect(text).toContain("disabled");
  });

  it("awaits async compaction in agent_settled before resolving and triggers once", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    let releaseCompact: (() => void) | undefined;
    agentCtx.onCompact((options) => {
      releaseCompact = () => options.onComplete?.();
    });

    await callCompactTool(pi);
    expect(agentCtx.compact).not.toHaveBeenCalled();

    let settled = false;
    const settlePromise = pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx).then(() => {
      settled = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(agentCtx.compact).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    releaseCompact?.();
    await settlePromise;
    expect(settled).toBe(true);

    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);
    expect(agentCtx.compact).toHaveBeenCalledTimes(1);
  });

  it("does nothing on agent_settled without a pending request", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);
    expect(agentCtx.compact).not.toHaveBeenCalled();
  });

  it("skips compaction and clears the flag when agent_settled is aborted", async () => {
    const pi = fakePi();
    const controller = registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.completeNextCompact();

    await callCompactTool(pi);
    expect(controller.isCompactRequested()).toBe(true);

    await pi.emit("agent_settled", { type: "agent_settled", aborted: true }, agentCtx);
    expect(controller.isCompactRequested()).toBe(false);
    expect(agentCtx.compact).not.toHaveBeenCalled();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("onComplete queues a prompt-free continuation message once even if called twice", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.onCompact((options) => {
      options.onComplete?.();
      options.onComplete?.();
      options.onError?.(new Error("late error"));
    });

    await callCompactTool(pi);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);

    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(agentCtx.notify).not.toHaveBeenCalled();
    const [message, options] = pi.sendMessage.mock.calls[0];
    expect(message.customType).toBe("pi-freehand-compaction-done");
    expect(message.display).toBe(true);
    expect(message.content).toContain("Compaction completed");
    expect(options).toEqual({ triggerTurn: true });
  });

  it("ignores a late onComplete after onError and deduplicates repeated execute() calls in one turn", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx("rpc");
    agentCtx.onCompact((options) => {
      options.onError?.(new Error("failed first"));
      options.onComplete?.();
    });

    await callCompactTool(pi);
    await callCompactTool(pi);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);

    expect(agentCtx.compact).toHaveBeenCalledTimes(1);
    expect(agentCtx.notify).toHaveBeenCalledWith(expect.stringContaining("failed first"), "error");
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("resolves agent_settled cleanly even if callbacks or sync error notifications throw on a disposed runner", async () => {
    const pi = fakePi();
    pi.sendMessage.mockImplementation(() => {
      throw new Error("Extension runner is no longer active");
    });
    registerCompactTool(pi.api, () => true);

    const completeCtx = fakeAgentCtx("rpc");
    completeCtx.completeNextCompact();
    await callCompactTool(pi);
    await expect(
      pi.emit("agent_settled", { type: "agent_settled", aborted: false }, completeCtx),
    ).resolves.toBeUndefined();

    const errorCtx = {
      get mode(): "rpc" {
        throw new Error("Extension runner is no longer active");
      },
      compact: vi.fn((options: CompactCallbacks) => options.onError?.(new Error("boom"))),
      ui: {
        notify: vi.fn(() => {
          throw new Error("Extension runner is no longer active");
        }),
      },
    };
    await callCompactTool(pi);
    await expect(
      pi.emit("agent_settled", { type: "agent_settled", aborted: false }, errorCtx),
    ).resolves.toBeUndefined();

    const syncCtx = {
      mode: "rpc" as const,
      compact: vi.fn(() => {
        throw "raw string error";
      }),
      ui: {
        notify: vi.fn(() => {
          throw new Error("Extension runner is no longer active");
        }),
      },
    };
    await callCompactTool(pi);
    await expect(pi.emit("agent_settled", { type: "agent_settled", aborted: false }, syncCtx)).resolves.toBeUndefined();
    expect(syncCtx.ui.notify).toHaveBeenCalledWith("Compaction failed: raw string error", "error");
  });

  it("onError notifies in non-TUI modes, suppresses duplicate errors in TUI, and suppresses cancellations", async () => {
    const rpcPi = fakePi();
    registerCompactTool(rpcPi.api, () => true);
    const rpcCtx = fakeAgentCtx("rpc");
    rpcCtx.failNextCompact("window too small");

    await callCompactTool(rpcPi);
    await rpcPi.emit("agent_settled", { type: "agent_settled", aborted: false }, rpcCtx);

    expect(rpcCtx.notify).toHaveBeenCalledWith(expect.stringContaining("window too small"), "error");
    expect(rpcPi.sendMessage).not.toHaveBeenCalled();

    const cancelCtx = fakeAgentCtx("rpc");
    cancelCtx.failNextCompact("Compaction cancelled");
    await callCompactTool(rpcPi);
    await rpcPi.emit("agent_settled", { type: "agent_settled", aborted: false }, cancelCtx);
    expect(cancelCtx.notify).not.toHaveBeenCalled();

    const tuiCtx = fakeAgentCtx("tui");
    tuiCtx.failNextCompact("window too small");
    await callCompactTool(rpcPi);
    await rpcPi.emit("agent_settled", { type: "agent_settled", aborted: false }, tuiCtx);
    expect(tuiCtx.notify).not.toHaveBeenCalled();
  });

  it("recovers and notifies when ctx.compact throws synchronously", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx("tui");
    agentCtx.onCompact(() => {
      throw new Error("sync failure");
    });

    await callCompactTool(pi);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);

    expect(agentCtx.notify).toHaveBeenCalledWith(expect.stringContaining("sync failure"), "error");
  });

  it("clears a pending request and skips compaction when disabled before agent_settled", async () => {
    let enabled = true;
    const pi = fakePi();
    const controller = registerCompactTool(pi.api, () => enabled);
    const agentCtx = fakeAgentCtx();

    await callCompactTool(pi);
    expect(controller.isCompactRequested()).toBe(true);
    enabled = false;

    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);

    expect(controller.isCompactRequested()).toBe(false);
    expect(agentCtx.compact).not.toHaveBeenCalled();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("clears a pending compact request on session_start, session_tree, and session_compact", async () => {
    const pi = fakePi();
    const controller = registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.completeNextCompact();

    await callCompactTool(pi);
    await pi.emit("session_start", { type: "session_start", reason: "new" }, agentCtx);
    expect(controller.isCompactRequested()).toBe(false);

    await callCompactTool(pi);
    await pi.emit("session_tree", { type: "session_tree", newLeafId: "n1", oldLeafId: "n0" }, agentCtx);
    expect(controller.isCompactRequested()).toBe(false);

    await callCompactTool(pi);
    await pi.emit("session_compact", { type: "session_compact", reason: "threshold" }, agentCtx);
    expect(controller.isCompactRequested()).toBe(false);

    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);
    expect(agentCtx.compact).not.toHaveBeenCalled();
  });
});
