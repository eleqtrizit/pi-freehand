import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { isCompactRequested, registerCompactTool } from "../src/compact-tool.ts";

/** Fake pi capturing tool registrations, handlers, and sent messages. */
function fakePi() {
  const tools: ToolDefinition[] = [];
  const handlers: Record<string, (event?: unknown, ctx?: unknown) => unknown> = {};
  const sendMessage = vi.fn();
  const api = {
    registerTool: (definition: ToolDefinition) => {
      tools.push(definition);
    },
    on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
      handlers[event] = handler;
    },
    sendMessage,
  } as unknown as ExtensionAPI;
  return { api, tools, handlers, sendMessage };
}

/** Fake agent ctx whose compact() defers to the script the test installs. */
function fakeAgentCtx() {
  let script: (options: { onComplete: () => void; onError: (error: Error) => void }) => void = () => {};
  const compact = vi.fn((options: { onComplete: () => void; onError: (error: Error) => void }) => {
    script(options);
  });
  const notify = vi.fn();
  return {
    compact,
    notify,
    ui: { notify },
    /** Runs the given side effect the next time compact() is called. */
    nextCompactRun(effect: () => void) {
      script = (_options) => effect();
    },
    /** Completes the next compact() call through onComplete. */
    completeNextCompact() {
      script = (options) => options.onComplete();
    },
    /** Fails the next compact() call through onError. */
    failNextCompact(message: string) {
      script = (options) => options.onError(new Error(message));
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
  return await (tool as { execute: () => Promise<unknown> }).execute();
}

describe("registerCompactTool", () => {
  it("registers a parameter-free compact tool; the prompt is not tool input", () => {
    const pi = fakePi();
    registerCompactTool(pi.api);
    const tool = compactToolOf(pi.tools);
    expect(tool.name).toBe("compact");
    const schema = tool.parameters as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toEqual([]);
  });

  it("execute() only schedules: no compaction during the turn", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api);
    const result = await (
      compactToolOf(pi.tools) as {
        execute: () => Promise<{ content: { type: "text"; text: string }[] }>;
      }
    ).execute();

    expect(isCompactRequested()).toBe(true);
    expect(result.content[0].text).toContain("Compaction scheduled");
  });

  it("fires the deferred compaction once, after the run settles, and awaits it", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.completeNextCompact();

    await callCompactTool(pi);
    expect(agentCtx.compact).not.toHaveBeenCalled();

    await pi.handlers.agent_settled({}, agentCtx);
    expect(agentCtx.compact).toHaveBeenCalledTimes(1);

    // Flag is consumed: a second settle must not re-trigger.
    await pi.handlers.agent_settled({}, agentCtx);
    expect(agentCtx.compact).toHaveBeenCalledTimes(1);
  });

  it("a settled handler without an outstanding request does nothing", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api);
    const agentCtx = fakeAgentCtx();
    await pi.handlers.agent_settled({}, agentCtx);
    expect(agentCtx.compact).not.toHaveBeenCalled();
  });

  it("onComplete queues a prompt-free continuation message for the model", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.completeNextCompact();

    await callCompactTool(pi);
    await pi.handlers.agent_settled({}, agentCtx);

    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = pi.sendMessage.mock.calls[0];
    expect(message.customType).toBe("pi-freehand-compaction-done");
    expect(message.content).toContain("Compaction completed");
    expect(options).toEqual({ triggerTurn: true });
  });

  it("onError reports the failure to the user without quiet loss", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.failNextCompact("window too small");

    await callCompactTool(pi);
    await pi.handlers.agent_settled({}, agentCtx);

    expect(agentCtx.notify).toHaveBeenCalledWith(expect.stringContaining("window too small"), "error");
    // No continuation message when compaction failed.
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("isEnabled() returning false skips compaction without consuming a pending request silently", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => false);
    const agentCtx = fakeAgentCtx();

    await callCompactTool(pi);
    await pi.handlers.agent_settled({}, agentCtx);

    expect(agentCtx.compact).not.toHaveBeenCalled();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("session_start clears a pending compact request", async () => {
    const pi = fakePi();
    registerCompactTool(pi.api, () => true);
    const agentCtx = fakeAgentCtx();
    agentCtx.completeNextCompact();

    await callCompactTool(pi);
    expect(isCompactRequested()).toBe(true);

    await pi.handlers.session_start?.({}, agentCtx);
    expect(isCompactRequested()).toBe(false);

    await pi.handlers.agent_settled({}, agentCtx);
    expect(agentCtx.compact).not.toHaveBeenCalled();
  });
});
