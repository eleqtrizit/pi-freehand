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

function fakeAgentCtx() {
  let script: (options: CompactCallbacks) => void = () => {};
  const compact = vi.fn((options: CompactCallbacks) => {
    script(options);
  });
  const notify = vi.fn();
  return {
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
  it("registers a parameter-free compact tool with defaultActive false", () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const tool = compactToolOf(pi.tools);
    expect(tool.name).toBe("compact");
    expect(tool.defaultActive).toBe(false);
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
    expect(message.content).toContain("Compaction completed");
    expect(options).toEqual({ triggerTurn: true });
  });

  it("onError reports the failure to the user without sending a continuation message", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.failNextCompact("window too small");

    await callCompactTool(pi);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);

    expect(agentCtx.notify).toHaveBeenCalledWith(expect.stringContaining("window too small"), "error");
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("recovers and notifies when ctx.compact throws synchronously", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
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

  it("session_start clears a pending compact request", async () => {
    const pi = fakePi();
    const controller = registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.completeNextCompact();

    await callCompactTool(pi);
    expect(controller.isCompactRequested()).toBe(true);

    await pi.emit("session_start", { type: "session_start", reason: "new" }, agentCtx);
    expect(controller.isCompactRequested()).toBe(false);

    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, agentCtx);
    expect(agentCtx.compact).not.toHaveBeenCalled();
  });
});
