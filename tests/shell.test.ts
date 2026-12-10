import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  type BashToolDetails,
  type ContextUsage,
  createBashToolDefinition,
  createPowerShellToolDefinition,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ToolCallEvent,
  type ToolResultEvent,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildCommandStatus, platformShellTool, registerShellStatusLine, withStatusLineContent } from "../src/shell.ts";

type AnyHandler = (event: unknown, ctx: unknown) => ToolResultEventResult | undefined;

function fakePi() {
  const handlers: Record<string, AnyHandler[]> = {};
  const api = {
    on: (event: string, handler: AnyHandler) => {
      handlers[event] ??= [];
      handlers[event].push(handler);
    },
  } as unknown as ExtensionAPI;
  return { api, handlers };
}

function makeToolCtx(contextUsage: ContextUsage | undefined, cwd?: string): ExtensionToolContext {
  return {
    cwd,
    getContextUsage: () => contextUsage,
    model: { provider: "test", id: "test-model" },
    thinkingLevel: "low",
    sessionManager: {
      getSessionId: () => "test-session",
      getSessionFile: () => "/tmp/session.jsonl",
    },
  } as unknown as ExtensionToolContext;
}

describe("platformShellTool", () => {
  it("selects powershell on win32 and bash on POSIX", () => {
    expect(platformShellTool("win32")).toBe("powershell");
    expect(platformShellTool("linux")).toBe("bash");
    expect(platformShellTool("darwin")).toBe("bash");
  });
});

describe("buildCommandStatus", () => {
  it("states wall time and context percentage", () => {
    expect(buildCommandStatus(3.24, { tokens: 84, contextWindow: 200, percent: 41.8 })).toBe(
      "[command took 3.2s; context 42% of window]",
    );
  });

  it("handles unknown wall time and post-compaction context", () => {
    expect(buildCommandStatus(undefined, { tokens: null, contextWindow: 200_000, percent: null })).toBe(
      "[command took unknown time; context unknown (right after compaction)]",
    );
  });

  it("distinguishes missing or zero-window context usage from post-compaction state", () => {
    expect(buildCommandStatus(1.5, undefined)).toBe("[command took 1.5s; context window unknown]");
    expect(buildCommandStatus(1.5, { tokens: 1_000, contextWindow: 0, percent: null })).toBe(
      "[command took 1.5s; context window unknown]",
    );
  });

  it("guards non-finite and negative numbers and computes percent from tokens when percent is null", () => {
    expect(buildCommandStatus(Number.NaN, { tokens: 50, contextWindow: 200, percent: null })).toBe(
      "[command took unknown time; context 25% of window]",
    );
    expect(buildCommandStatus(Number.POSITIVE_INFINITY, { tokens: 50, contextWindow: 200, percent: Number.NaN })).toBe(
      "[command took unknown time; context 25% of window]",
    );
    expect(
      buildCommandStatus(-2, {
        tokens: Number.POSITIVE_INFINITY,
        contextWindow: Number.POSITIVE_INFINITY,
        percent: null,
      }),
    ).toBe("[command took unknown time; context window unknown]");
    expect(buildCommandStatus(1, { tokens: Number.NaN, contextWindow: 200, percent: null })).toBe(
      "[command took 1.0s; context unknown (right after compaction)]",
    );
  });
});

describe("withStatusLineContent", () => {
  it("inserts the status line before a trailing truncation footer so pi's TUI deduplication still works", () => {
    const fullOutputPath = "/tmp/pi-bash-abc.log";
    const original: (TextContent | ImageContent)[] = [
      {
        type: "text",
        text: `line 99\nline 100\n\n[Showing lines 99-100 of 100. Full output: ${fullOutputPath}]`,
      },
    ];
    const details: BashToolDetails = {
      truncation: {
        content: "line 99\nline 100",
        truncated: true,
        truncatedBy: "lines",
        totalLines: 100,
        totalBytes: 2000,
        outputLines: 2,
        outputBytes: 40,
        lastLinePartial: false,
        firstLineExceedsLimit: false,
        maxLines: 2000,
        maxBytes: 51200,
      },
      fullOutputPath,
    };

    const updated = withStatusLineContent(original, "[command took 0.4s; context 25% of window]", details);
    const text = (updated[0] as TextContent).text;
    expect(text).toBe(
      `line 99\nline 100\n\n[command took 0.4s; context 25% of window]\n\n[Showing lines 99-100 of 100. Full output: ${fullOutputPath}]`,
    );
    expect((original[0] as TextContent).text).not.toContain("[command took");
  });

  it("prepends a text block when content has no text blocks", () => {
    const image: ImageContent = { type: "image", data: "abc", mimeType: "image/png" };
    const updated = withStatusLineContent([image], "[command took 0.1s; context 10% of window]");
    expect(updated).toEqual([{ type: "text", text: "[command took 0.1s; context 10% of window]" }, image]);
  });

  it("avoids leading blank lines when the first text block is empty and targets the last text block", () => {
    const updated = withStatusLineContent([{ type: "text", text: "" }], "[command took 0.1s; context 10% of window]");
    expect(updated).toEqual([{ type: "text", text: "[command took 0.1s; context 10% of window]" }]);

    const multi = withStatusLineContent(
      [
        { type: "text", text: "prefix" },
        { type: "image", data: "abc", mimeType: "image/png" },
        { type: "text", text: "tail" },
      ],
      "[command took 0.2s; context 10% of window]",
    );
    expect(multi).toEqual([
      { type: "text", text: "prefix" },
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: "tail\n\n[command took 0.2s; context 10% of window]" },
    ]);

    const fullOutputError = "disk full";
    const footerOnly = withStatusLineContent(
      [{ type: "text", text: `\n\n[Truncated. ${fullOutputError}]` }],
      "[command took 0.3s; context 10% of window]",
      {
        truncation: {
          content: "",
          truncated: true,
          truncatedBy: "bytes",
          totalLines: 1,
          totalBytes: 100,
          outputLines: 0,
          outputBytes: 0,
          lastLinePartial: false,
          firstLineExceedsLimit: false,
          maxLines: 2000,
          maxBytes: 51200,
        },
        fullOutputError,
      },
    );
    expect((footerOnly[0] as TextContent).text).toBe(
      `[command took 0.3s; context 10% of window]\n\n[Truncated. ${fullOutputError}]`,
    );
  });
});

describe("registerShellStatusLine", () => {
  it("appends the status line to real shell tool output and preserves structuredContent", async () => {
    const pi = fakePi();
    const shellName = platformShellTool();
    registerShellStatusLine(pi.api, () => true, shellName);

    const definition =
      shellName === "powershell"
        ? createPowerShellToolDefinition(process.cwd())
        : createBashToolDefinition(process.cwd());
    const usage: ContextUsage = { tokens: 100, contextWindow: 200, percent: 50 };
    const ctx = makeToolCtx(usage);
    const raw = await definition.execute(
      "call-1",
      { command: "echo hello" },
      new AbortController().signal,
      undefined,
      ctx,
    );

    const event = {
      type: "tool_result",
      toolName: shellName,
      toolCallId: "call-1",
      input: { command: "echo hello" },
      content: raw.content,
      details: raw.details,
      structuredContent: raw.structuredContent,
      isError: false,
    } as unknown as ToolResultEvent;

    const hookResult = pi.handlers.tool_result[0](event, ctx);
    const text = (hookResult?.content?.[0] as TextContent | undefined)?.text ?? "";
    expect(text).toContain("hello");
    expect(text).toMatch(/\[command took \d+\.\d+s; context 50% of window\]$/);
    expect(hookResult?.structuredContent).toEqual(raw.structuredContent);
  });

  it("appends the status line to failing shell commands too", async () => {
    const pi = fakePi();
    const shellName = platformShellTool();
    registerShellStatusLine(pi.api, () => true, shellName);

    const definition =
      shellName === "powershell"
        ? createPowerShellToolDefinition(process.cwd())
        : createBashToolDefinition(process.cwd());
    const ctx = makeToolCtx({ tokens: 10, contextWindow: 100, percent: 10 });
    const raw = await definition.execute("call-2", { command: "exit 3" }, new AbortController().signal, undefined, ctx);

    const event = {
      type: "tool_result",
      toolName: shellName,
      toolCallId: "call-2",
      input: { command: "exit 3" },
      content: raw.content,
      details: raw.details,
      structuredContent: raw.structuredContent,
      isError: true,
    } as unknown as ToolResultEvent;

    const hookResult = pi.handlers.tool_result[0](event, ctx);
    const text = (hookResult?.content?.find((b) => b.type === "text") as TextContent | undefined)?.text ?? "";
    expect(text).toContain("Command exited with code 3");
    expect(text).toMatch(/\[command took \d+\.\d+s; context 10% of window\]$/);
  });

  it("handles missing structuredContent and preserves truncation footers end-to-end", () => {
    const pi = fakePi();
    registerShellStatusLine(pi.api, () => true, "bash");
    const ctx = makeToolCtx({ tokens: 50, contextWindow: 100, percent: 50 });

    const timeoutEvent = {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "call-timeout",
      input: { command: "sleep 60" },
      content: [{ type: "text", text: "Command timed out" }],
      details: undefined,
      structuredContent: undefined,
      isError: true,
    } as unknown as ToolResultEvent;
    const timeoutResult = pi.handlers.tool_result[0](timeoutEvent, ctx);
    expect((timeoutResult?.content?.[0] as TextContent | undefined)?.text).toBe(
      "Command timed out\n\n[command took unknown time; context 50% of window]",
    );
    expect("structuredContent" in (timeoutResult ?? {})).toBe(false);

    const fullOutputPath = "/tmp/pi-bash-truncated.log";
    const truncatedEvent = {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "call-trunc",
      input: { command: "cat big" },
      content: [{ type: "text", text: `tail\n\n[Showing last lines. Full output: ${fullOutputPath}]` }],
      details: {
        truncation: {
          content: "tail",
          truncated: true,
          truncatedBy: "lines",
          totalLines: 5000,
          totalBytes: 100000,
          outputLines: 1,
          outputBytes: 4,
          lastLinePartial: false,
          firstLineExceedsLimit: false,
          maxLines: 2000,
          maxBytes: 51200,
        },
        fullOutputPath,
      },
      structuredContent: { wall_time_seconds: 0.4 },
      isError: false,
    } as unknown as ToolResultEvent;
    const truncResult = pi.handlers.tool_result[0](truncatedEvent, ctx);
    expect((truncResult?.content?.[0] as TextContent | undefined)?.text).toBe(
      `tail\n\n[command took 0.4s; context 50% of window]\n\n[Showing last lines. Full output: ${fullOutputPath}]`,
    );
    expect(truncResult?.structuredContent).toEqual({ wall_time_seconds: 0.4 });
  });

  it("returns undefined when disabled, for non-shell tools, or for nested tool calls", () => {
    const pi = fakePi();
    registerShellStatusLine(pi.api, () => false, "bash");
    const ctx = makeToolCtx({ tokens: 50, contextWindow: 100, percent: 50 });
    const bashEvent = {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "call-3",
      input: { command: "echo hi" },
      content: [{ type: "text", text: "hi\n" }],
      details: undefined,
      structuredContent: { wall_time_seconds: 0.2 },
      isError: false,
    } as unknown as ToolResultEvent;
    expect(pi.handlers.tool_result[0](bashEvent, ctx)).toBeUndefined();

    const enabledPi = fakePi();
    registerShellStatusLine(enabledPi.api, () => true, "bash");
    const readEvent = { ...bashEvent, toolName: "read" } as unknown as ToolResultEvent;
    expect(enabledPi.handlers.tool_result[0](readEvent, ctx)).toBeUndefined();

    const nestedEvent = {
      ...bashEvent,
      toolCallId: "parent-1/0",
      parentToolCallId: "parent-1",
    } as unknown as ToolResultEvent;
    expect(enabledPi.handlers.tool_result[0](nestedEvent, ctx)).toBeUndefined();

    const psPi = fakePi();
    registerShellStatusLine(psPi.api, () => true, "powershell");
    expect(psPi.handlers.tool_result[0](bashEvent, ctx)).toBeUndefined();
    const psEvent = {
      ...bashEvent,
      toolName: "powershell",
      structuredContent: ["malformed"],
    } as unknown as ToolResultEvent;
    const psResult = psPi.handlers.tool_result[0](psEvent, ctx);
    expect((psResult?.content?.[0] as TextContent | undefined)?.text).toBe(
      "hi\n\n\n[command took unknown time; context 50% of window]",
    );
  });

  it("appends unified diffs for modified existing files and ignores new files", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-freehand-shell-diff-"));
    try {
      writeFileSync(join(dir, "tracked.ts"), "const a = 1;\n");
      const pi = fakePi();
      registerShellStatusLine(pi.api, () => true, "bash");
      const ctx = makeToolCtx({ tokens: 50, contextWindow: 100, percent: 50 }, dir);

      const callEvent = {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-diff-1",
        input: { command: "edit files" },
      } as unknown as ToolCallEvent;
      pi.handlers.tool_call[0](callEvent, ctx);

      writeFileSync(join(dir, "tracked.ts"), "const a = 2;\n");
      writeFileSync(join(dir, "untracked.ts"), "const b = 3;\n");

      const resultEvent = {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "call-diff-1",
        input: { command: "edit files" },
        content: [{ type: "text", text: "ok" }],
        details: undefined,
        structuredContent: { wall_time_seconds: 0.2 },
        isError: false,
      } as unknown as ToolResultEvent;

      const hookResult = pi.handlers.tool_result[0](resultEvent, ctx);
      const text = (hookResult?.content?.[0] as TextContent | undefined)?.text ?? "";
      expect(text).toContain("[file changes]");
      expect(text).toContain("--- a/tracked.ts");
      expect(text).toContain("-const a = 1;");
      expect(text).toContain("+const a = 2;");
      expect(text).not.toContain("untracked.ts");
      expect(text).toMatch(/\[command took 0\.2s; context 50% of window\]$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
