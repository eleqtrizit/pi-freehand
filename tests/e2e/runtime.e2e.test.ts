import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { menuOptions, projectSettingsPath } from "../../src/enablement.ts";
import { platformShellTool } from "../../src/shell.ts";
import {
  createRealPiHarness,
  declaredToolNames,
  extractMessageText,
  nonSystemMessagesText,
  type RealPiHarness,
  systemMessagesText,
} from "./helpers.ts";

const [enableFolder, enableSession, , disableFolder, disableSession] = menuOptions();
const harnesses: RealPiHarness[] = [];
const extraDirs: string[] = [];

async function bootHarness(options?: Parameters<typeof createRealPiHarness>[0]): Promise<RealPiHarness> {
  const harness = await createRealPiHarness(options);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness) {
      await harness.dispose();
    }
  }
  while (extraDirs.length > 0) {
    const dir = extraDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("pi-freehand real AgentSessionRuntime E2E", () => {
  it("starts inert by default, toggles cleanly via /freehand, runs real shell with status line, preserves turn 2+ rules, and prevents disabled meter leaks", async () => {
    const shell = platformShellTool();
    const webSearchTool: ToolDefinition = {
      name: "web_search",
      label: "Web search",
      description: "Search the web",
      promptSnippet: "Search the web for documentation",
      parameters: Type.Object({ query: Type.String() }),
      async execute() {
        return { content: [{ type: "text", text: "search result" }], details: {} };
      },
    };

    const harness = await bootHarness({ customTools: [webSearchTool] });

    harness.llm.enqueue({ type: "message", text: "disabled reply" });
    await harness.session.prompt("hello while disabled");

    const disabledReq = harness.llm.requests[0];
    expect(declaredToolNames(disabledReq)).toContain("read");
    expect(declaredToolNames(disabledReq)).toContain("web_search");
    expect(declaredToolNames(disabledReq)).not.toContain("compact");
    expect(systemMessagesText(disabledReq)).not.toContain("one shell tool");
    expect(systemMessagesText(disabledReq)).not.toContain("<file-editing>");

    await harness.selectFreehandMenu(enableSession);
    expect(harness.session.getActiveToolNames()).toEqual([shell, "web_search", "compact"]);

    const shellCommand = shell === "powershell" ? "Write-Output pi-freehand-live-ok" : "echo pi-freehand-live-ok";
    harness.llm.enqueue(
      {
        type: "message",
        toolCalls: [{ id: "call-shell-1", name: shell, arguments: { command: shellCommand } }],
        usage: { promptTokens: 2000, completionTokens: 50, cachedTokens: 500 },
      },
      {
        type: "message",
        text: "shell command finished",
        usage: { promptTokens: 2500, completionTokens: 80, cachedTokens: 1500 },
      },
    );
    await harness.session.prompt("run a shell echo");

    const enabledTurn1 = harness.llm.requests[1];
    expect(declaredToolNames(enabledTurn1)).toEqual([shell, "web_search", "compact"]);
    const enabledTurn1System = systemMessagesText(enabledTurn1);
    expect(enabledTurn1System).toContain("one shell tool");
    expect(enabledTurn1System).toContain("<file-editing>");
    expect(enabledTurn1System).toContain("## File Reading and Editing");
    expect(enabledTurn1System).toContain("[file changes]");
    expect(enabledTurn1System).not.toContain("difflib.unified_diff");
    expect(enabledTurn1System).not.toContain("read-image");
    expect(enabledTurn1System).toContain("[meter]");
    expect(enabledTurn1System).not.toContain("PI_*");

    const enabledTurn2 = harness.llm.requests[2];
    const toolMessages = enabledTurn2.messages.filter((m) => m.role === "tool").map(extractMessageText);
    expect(toolMessages.join("\n")).toContain("pi-freehand-live-ok");
    expect(toolMessages.join("\n")).toMatch(/\[command took \d+\.\d+s; context \d+% of window\]/);
    expect(systemMessagesText(enabledTurn2)).not.toContain("PI_*");

    harness.llm.enqueue({
      type: "message",
      text: "second prompt reply",
      usage: { promptTokens: 3000, completionTokens: 60, cachedTokens: 2000 },
    });
    await harness.session.prompt("next prompt sees meter");

    const secondPromptReq = harness.llm.requests[3];
    const secondPromptText = nonSystemMessagesText(secondPromptReq);
    expect(secondPromptText).toContain("[meter] Context:");
    expect(secondPromptText).toContain("1,500 served from cache");
    expect(secondPromptText).toContain("Estimated cost so far: $");

    await harness.selectFreehandMenu(disableSession);
    expect(harness.session.getActiveToolNames()).toEqual(
      expect.arrayContaining(["read", "edit", "write", shell, "web_search"]),
    );
    expect(harness.session.getActiveToolNames()).not.toContain("compact");

    harness.llm.enqueue({ type: "message", text: "after disable reply" });
    await harness.session.prompt("prompt after disable");

    const afterDisableReq = harness.llm.requests[4];
    expect(declaredToolNames(afterDisableReq)).toContain("read");
    expect(declaredToolNames(afterDisableReq)).not.toContain("compact");
    const lastMessages = afterDisableReq.messages
      .filter((m) => m.role !== "system" && m.role !== "developer")
      .slice(-2)
      .map(extractMessageText)
      .join("\n");
    expect(lastMessages).not.toContain("[meter] Context:");
    expect(harness.extensionErrors).toEqual([]);
  });

  it("prevents stale meters across manual compact, navigateTree, and reload, and never stores compaction prompts on disk", async () => {
    const shell = platformShellTool();
    const harness = await bootHarness({ freehandEnabled: true, keepRecentTokens: 1 });

    harness.llm.enqueue({ type: "message", text: "initial work on auth module" });
    await harness.session.prompt("inspect auth module");

    harness.llm.enqueue({ type: "message", text: "added token validation tests" });
    await harness.session.prompt("add token tests");

    const firstUserEntry = harness.session.sessionManager
      .getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "user");
    if (!firstUserEntry) {
      throw new Error("Expected first user entry in session");
    }

    harness.llm.enqueue(
      { type: "message", text: "MANUAL_SECRET_COMPACTION_PROMPT_ABC" },
      { type: "message", text: "MANUAL_CLEAN_SUMMARY_XYZ" },
    );
    const compactResult = await harness.session.compact("FOCUS_ONLY_ON_AUTH_TOKENS");
    expect(compactResult.summary).toBe("MANUAL_CLEAN_SUMMARY_XYZ");

    const sideCallA = harness.llm.requests[2];
    const sideCallB = harness.llm.requests[3];
    expect(nonSystemMessagesText(sideCallA)).toContain("<user-focus>\nFOCUS_ONLY_ON_AUTH_TOKENS\n</user-focus>");
    expect(nonSystemMessagesText(sideCallB)).toContain("MANUAL_SECRET_COMPACTION_PROMPT_ABC");

    const onDiskAfterCompact = harness.readSessionFile();
    expect(onDiskAfterCompact).toContain("MANUAL_CLEAN_SUMMARY_XYZ");
    expect(onDiskAfterCompact).not.toContain("MANUAL_SECRET_COMPACTION_PROMPT_ABC");
    expect(onDiskAfterCompact).not.toContain("FOCUS_ONLY_ON_AUTH_TOKENS");

    harness.llm.enqueue({ type: "message", text: "reply after manual compact" });
    await harness.session.prompt("continue after manual compact");

    const postCompactReq = harness.llm.requests[4];
    expect(
      postCompactReq.messages
        .filter((m) => m.role !== "system" && m.role !== "developer")
        .slice(-2)
        .map(extractMessageText)
        .join("\n"),
    ).not.toContain("[meter] Context:");

    await harness.session.navigateTree(firstUserEntry.id, { summarize: false });
    expect(harness.session.getActiveToolNames()).toEqual([shell, "compact"]);

    harness.llm.enqueue({ type: "message", text: "reply on branched tree" });
    await harness.session.prompt("prompt on earlier branch");

    const postTreeReq = harness.llm.requests[5];
    expect(nonSystemMessagesText(postTreeReq)).not.toContain("[meter] Context:");

    await harness.session.reload();
    expect(harness.session.getActiveToolNames()).toEqual([shell, "compact"]);

    harness.llm.enqueue({ type: "message", text: "reply after reload" });
    await harness.session.prompt("prompt after reload");

    const postReloadReq = harness.llm.requests[6];
    expect(
      postReloadReq.messages
        .filter((m) => m.role !== "system" && m.role !== "developer")
        .slice(-2)
        .map(extractMessageText)
        .join("\n"),
    ).not.toContain("[meter] Context:");

    await harness.selectFreehandMenu(disableSession);
    expect(harness.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "edit", "write"]));
    expect(harness.session.getActiveToolNames()).not.toContain("compact");
    expect(harness.extensionErrors).toEqual([]);
  });

  it("injects pi-freehand guidance into a custom section when SYSTEM.md is present and preserves peer extension promptGuidelines", async () => {
    const customPromptHarness = await bootHarness({
      freehandEnabled: true,
      systemMd: "Custom system prompt from SYSTEM.md",
    });

    customPromptHarness.llm.enqueue({ type: "message", text: "custom prompt reply" });
    await customPromptHarness.session.prompt("hello custom system");

    const customSystem = systemMessagesText(customPromptHarness.llm.requests[0]);
    expect(customSystem).toContain("Custom system prompt from SYSTEM.md");
    expect(customSystem).toContain("<pi-freehand>");
    expect(customSystem).toContain("one shell tool");
    expect(customSystem).toContain("[meter]");

    const peerDir = mkdtempSync(join(tmpdir(), "pi-freehand-peer-ext-"));
    extraDirs.push(peerDir);
    const peerExtPath = join(peerDir, "peer.ts");
    writeFileSync(
      peerExtPath,
      [
        "export default function registerPeer(pi) {",
        '  pi.on("before_agent_start", (event) => {',
        '    event.systemPromptOptions.promptGuidelines.push("Peer extension custom guideline");',
        "  });",
        "}",
      ].join("\n"),
      "utf8",
    );

    const peerHarness = await bootHarness({
      freehandEnabled: true,
      additionalExtensionPaths: [peerExtPath],
    });
    peerHarness.llm.enqueue({ type: "message", text: "peer reply" });
    await peerHarness.session.prompt("check peer guidelines");

    const peerSystem = systemMessagesText(peerHarness.llm.requests[0]);
    expect(peerSystem).toContain("Peer extension custom guideline");
    expect(peerSystem).toContain("one shell tool");
    expect(peerHarness.extensionErrors).toEqual([]);
  });

  it("restores built-in tools across session-only /reload and isolates session-only enablement across runtime.newSession()", async () => {
    const harness = await bootHarness();
    await harness.selectFreehandMenu(enableSession);
    expect(harness.session.getActiveToolNames()).not.toContain("read");
    expect(harness.session.getActiveToolNames()).toContain("compact");

    await harness.session.reload();
    expect(harness.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "edit", "write"]));
    expect(harness.session.getActiveToolNames()).not.toContain("compact");

    await harness.selectFreehandMenu(enableSession);
    expect(harness.session.getActiveToolNames()).toContain("compact");

    const switched = await harness.runtime.newSession();
    expect(switched.cancelled).toBe(false);
    expect(harness.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "edit", "write"]));
    expect(harness.session.getActiveToolNames()).not.toContain("compact");
    expect(harness.extensionErrors).toEqual([]);
  });

  it("runs deferred compact tool on agent_settled, continues without a stale meter, and keeps the authored prompt off disk", async () => {
    const harness = await bootHarness({ freehandEnabled: true, keepRecentTokens: 1 });

    harness.llm.enqueue({ type: "message", text: "investigated database migration" });
    await harness.session.prompt("investigate migration");

    harness.llm.enqueue(
      {
        type: "message",
        toolCalls: [{ id: "call-compact-1", name: "compact", arguments: {} }],
      },
      {
        type: "message",
        text: "wrapping up before compaction",
      },
      {
        type: "message",
        text: "DEFERRED_SECRET_COMPACTION_PROMPT_777",
      },
      {
        type: "message",
        text: "DEFERRED_MODEL_SUMMARY_888",
      },
      {
        type: "message",
        text: "continuing seamlessly after compaction",
      },
    );

    await harness.session.prompt("please compact now");

    expect(harness.llm.requests).toHaveLength(6);
    const continuationReq = harness.llm.requests[5];
    const continuationText = nonSystemMessagesText(continuationReq);
    expect(continuationText).toContain("Compaction completed");
    expect(continuationText).toContain("DEFERRED_MODEL_SUMMARY_888");
    expect(
      continuationReq.messages
        .filter((m) => m.role !== "system" && m.role !== "developer")
        .slice(-2)
        .map(extractMessageText)
        .join("\n"),
    ).not.toContain("[meter] Context:");

    const sessionJsonl = harness.readSessionFile();
    expect(sessionJsonl).toContain("DEFERRED_MODEL_SUMMARY_888");
    expect(sessionJsonl).not.toContain("DEFERRED_SECRET_COMPACTION_PROMPT_777");
    expect(harness.extensionErrors).toEqual([]);
  });

  it("cancels cleanly on compaction abort without falling back to pi default compaction", async () => {
    const harness = await bootHarness({ freehandEnabled: true, keepRecentTokens: 1 });

    harness.llm.enqueue({ type: "message", text: "first turn history" });
    await harness.session.prompt("build some history");

    harness.llm.enqueue({ type: "message", text: "second turn history" });
    await harness.session.prompt("build more history");

    const requestsBeforeAbort = harness.llm.requests.length;
    harness.llm.enqueue({
      type: "custom",
      handle: async (_request, _req, res) => {
        harness.session.abortCompaction();
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(499);
              res.end();
            }
            resolveWait();
          }, 500);
          res.once("close", () => {
            clearTimeout(timer);
            resolveWait();
          });
        });
      },
    });

    await expect(harness.session.compact()).rejects.toThrow("Compaction cancelled");
    expect(harness.llm.requests.length).toBe(requestsBeforeAbort + 1);
    expect(harness.notifications.filter((n) => n.type === "warning")).toEqual([]);
    expect(harness.extensionErrors).toEqual([]);
  });

  it("falls back to pi default compaction when a model-authored side call fails", async () => {
    const harness = await bootHarness({ freehandEnabled: true, keepRecentTokens: 1 });

    harness.llm.enqueue({ type: "message", text: "first turn history" });
    await harness.session.prompt("build some history");

    harness.llm.enqueue({ type: "message", text: "second turn history" });
    await harness.session.prompt("build more history");

    harness.llm.enqueue(
      { type: "error", status: 400, message: "synthetic side-call failure" },
      { type: "message", text: "PI_DEFAULT_FALLBACK_SUMMARY" },
      { type: "message", text: "PI_DEFAULT_TURN_PREFIX_SUMMARY" },
    );
    const fallbackResult = await harness.session.compact();
    expect(fallbackResult.summary).toContain("PI_DEFAULT_FALLBACK_SUMMARY");
    expect(fallbackResult.summary).toContain("PI_DEFAULT_TURN_PREFIX_SUMMARY");
    expect(
      harness.notifications.some((n) => n.type === "warning" && n.message.includes("Model-authored compaction failed")),
    ).toBe(true);
    expect(harness.extensionErrors).toEqual([]);
  });

  it("activates built-in codemode when enabled, keeps its guideline, and deactivates it on disable and reload", async () => {
    const shell = platformShellTool();
    const harness = await bootHarness({ enableCodemodeExtension: true });

    harness.llm.enqueue({ type: "message", text: "disabled with codemode available" });
    await harness.session.prompt("check disabled tools");
    expect(declaredToolNames(harness.llm.requests[0])).not.toContain("codemode");

    await harness.selectFreehandMenu(enableSession);
    expect(harness.session.getActiveToolNames()).toEqual([shell, "compact", "codemode"]);

    harness.llm.enqueue({ type: "message", text: "enabled with codemode active" });
    await harness.session.prompt("check enabled tools");
    const enabledReq = harness.llm.requests[1];
    expect(declaredToolNames(enabledReq)).toEqual([shell, "compact", "codemode"]);
    expect(systemMessagesText(enabledReq)).toContain("Use codemode");
    expect(systemMessagesText(enabledReq)).toContain("one shell tool");

    await harness.selectFreehandMenu(disableSession);
    expect(harness.session.getActiveToolNames()).not.toContain("codemode");
    expect(harness.session.getActiveToolNames()).not.toContain("compact");

    await harness.selectFreehandMenu(enableSession);
    expect(harness.session.getActiveToolNames()).toContain("codemode");
    await harness.session.reload();
    expect(harness.session.getActiveToolNames()).not.toContain("codemode");
    expect(harness.extensionErrors).toEqual([]);
  });

  it("persists per-folder enablement in ./.pi/settings.json and overrides global settings across reload and /new", async () => {
    const shell = platformShellTool();
    const harness = await bootHarness({ freehandEnabled: false, enableCodemodeExtension: true });

    await harness.selectFreehandMenu(enableFolder);
    const folderFile = projectSettingsPath(harness.cwd);
    expect(JSON.parse(readFileSync(folderFile, "utf8"))).toEqual({ freehand: { enabled: true } });
    expect(harness.session.getActiveToolNames()).toEqual([shell, "compact", "codemode"]);

    await harness.session.reload();
    expect(harness.session.getActiveToolNames()).toEqual([shell, "compact", "codemode"]);

    await harness.runtime.newSession();
    expect(harness.session.getActiveToolNames()).toEqual([shell, "compact", "codemode"]);

    await harness.selectFreehandMenu(disableFolder);
    expect(JSON.parse(readFileSync(folderFile, "utf8"))).toEqual({ freehand: { enabled: false } });
    expect(harness.session.getActiveToolNames()).not.toContain("compact");
    expect(harness.session.getActiveToolNames()).not.toContain("codemode");

    const globalOnFolderOff = await bootHarness({
      freehandEnabled: true,
      projectFreehandEnabled: false,
      enableCodemodeExtension: true,
    });
    expect(globalOnFolderOff.session.getActiveToolNames()).not.toContain("compact");
    expect(globalOnFolderOff.session.getActiveToolNames()).not.toContain("codemode");
    expect(globalOnFolderOff.session.getActiveToolNames()).toContain("read");
    expect(harness.extensionErrors).toEqual([]);
    expect(globalOnFolderOff.extensionErrors).toEqual([]);
  });

  it("includes the read-image warning in <file-editing> only when a read-image tool is active", async () => {
    const readImageTool: ToolDefinition = {
      name: "read-image",
      label: "Read image",
      description: "Inspect an image file",
      promptSnippet: "Inspect an image file",
      parameters: Type.Object({ path: Type.String() }),
      async execute() {
        return { content: [{ type: "text", text: "image" }], details: {} };
      },
    };
    const harness = await bootHarness({ freehandEnabled: true, customTools: [readImageTool] });

    harness.llm.enqueue({ type: "message", text: "checked read-image prompt" });
    await harness.session.prompt("inspect prompt");
    const systemText = systemMessagesText(harness.llm.requests[0]);
    expect(systemText).toContain("<file-editing>");
    expect(systemText).toContain("Never call `read-image` on source code or text files; it is for images only.");
    expect(harness.extensionErrors).toEqual([]);
  });
});
