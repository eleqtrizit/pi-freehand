import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildCommandStatus, platformShellTool, registerShellTool } from "../src/shell.ts";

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

describe("registerShellTool", () => {
  it("registers the platform shell under its built-in name", () => {
    const pi = fakePi();
    registerShellTool(pi.api, process.cwd(), () => true);
    expect(pi.tools.map((t) => t.name)).toEqual([platformShellTool()]);
  });

  it("appends the status line to real results", async () => {
    const pi = fakePi();
    registerShellTool(pi.api, process.cwd(), () => true);
    const result = await runTool(pi.tools[0], "echo hello", 50);
    const text = result.content[0].text ?? "";
    expect(text).toContain("hello");
    expect(text).toMatch(/\[command took \d+\.\d+s; context 50% of window\]$/);
  });

  it("appends the status line to failing commands too, keeping isError", async () => {
    const pi = fakePi();
    registerShellTool(pi.api, process.cwd(), () => true);
    const result = await runTool(pi.tools[0], "exit 3", 10);
    expect(result.isError).toBe(true);
    const text = result.content.find((b) => b.type === "text")?.text ?? "";
    expect(text).toContain("Command exited with code 3");
    expect(text).toMatch(/\[command took \d+\.\d+s; context 10% of window\]$/);
  });

  it("skips the status line when pi-freehand is disabled", async () => {
    const pi = fakePi();
    registerShellTool(pi.api, process.cwd(), () => false);
    const result = await runTool(pi.tools[0], "echo hello", 50);
    expect(result.content[0].text).toBe("hello\n");
  });

  it("never produces the string 'undefined' when a text block has no text", async () => {
    const pi = fakePi();
    registerShellTool(pi.api, process.cwd(), () => true);
    const result = await runTool(pi.tools[0], "printf ''", 50);
    const text = result.content.find((b) => b.type === "text")?.text ?? "";
    expect(text).not.toContain("undefined");
    expect(text).toMatch(/\[command took \d+\.\d+s; context 50% of window\]$/);
  });
});
