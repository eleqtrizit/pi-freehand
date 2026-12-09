import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildCommandStatus, registerBashTool } from "../src/bash.ts";

function fakePi() {
  const tools: ToolDefinition[] = [];
  const api = {
    registerTool: (definition: ToolDefinition) => {
      tools.push(definition);
    },
  } as unknown as ExtensionAPI;
  return { api, tools };
}

function toolCtx(contextPercent: number | null) {
  return {
    getContextUsage: () => ({ tokens: 1, contextWindow: 2, percent: contextPercent }),
    // The local shell backend reads these to expose PI_* env vars.
    model: { provider: "test", id: "test-model" },
    thinkingLevel: "low",
    sessionManager: {
      getSessionId: () => "test-session",
      getSessionFile: () => "/tmp/session.jsonl",
    },
  };
}

async function runTool(tool: ToolDefinition, command: string, contextPercent: number | null) {
  return await (
    tool as {
      execute: (
        toolCallId: string,
        params: { command: string },
        signal: AbortSignal,
        onUpdate: unknown,
        ctx: unknown,
      ) => Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>;
    }
  ).execute("call-1", { command }, new AbortController().signal, undefined, toolCtx(contextPercent));
}

describe("buildCommandStatus", () => {
  it("states wall time and context percentage", () => {
    expect(buildCommandStatus(3.24, 41.8)).toBe("[command took 3.2s; context 42% of window]");
  });

  it("handles unknown wall time and post-compaction context", () => {
    expect(buildCommandStatus(undefined, null)).toBe(
      "[command took unknown time; context unknown (right after compaction)]",
    );
  });
});

describe("registerBashTool", () => {
  it("keeps the built-in name while appending the status line to real results", async () => {
    const pi = fakePi();
    registerBashTool(pi.api, process.cwd());
    expect(pi.tools.map((t) => t.name)).toEqual(["bash"]);

    const result = await runTool(pi.tools[0], "echo hello", 50);
    const text = result.content[0].text ?? "";
    expect(text).toContain("hello");
    expect(text).toMatch(/\[command took \d+\.\d+s; context 50% of window\]$/);
  });

  it("appends the status line to failing commands too, keeping isError", async () => {
    const pi = fakePi();
    registerBashTool(pi.api, process.cwd());
    const result = await runTool(pi.tools[0], "exit 3", 10);
    expect(result.isError).toBe(true);
    const text = result.content.find((b) => b.type === "text")?.text ?? "";
    expect(text).toContain("Command exited with code 3");
    expect(text).toMatch(/\[command took \d+\.\d+s; context 10% of window\]$/);
  });
});
