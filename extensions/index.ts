import { type AssistantMessage, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildCliGuidelines, findInstalledClis, PREFERRED_CLIS } from "../src/cli-tools.ts";
import { registerCompactTool } from "../src/compact-tool.ts";
import { type CompactionDeps, modelAuthoredCompaction } from "../src/compaction.ts";
import { createEnablementState, menuOptions } from "../src/enablement.ts";
import { registerMeter } from "../src/meter.ts";
import { buildFileEditingSection, buildPromptGuidelines } from "../src/prompt.ts";
import { platformShellTool, registerShellStatusLine } from "../src/shell.ts";

const COMPACT_TOOL_NAME = "compact";
const CODEMODE_TOOL_NAME = "codemode";

const BUILT_IN_MANAGED_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls", "bash", "powershell"]);

function disabledToolsFor(shell: "bash" | "powershell"): Set<string> {
  return new Set(["read", "edit", "write", "grep", "find", "ls", shell === "powershell" ? "bash" : "powershell"]);
}

function localIsoDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function compactionDeps(ctx: ExtensionContext): CompactionDeps {
  const callModel = async (text: string, signal: AbortSignal): Promise<AssistantMessage> => {
    const model = ctx.model;
    if (!model) {
      throw new Error("No model selected");
    }
    return await ctx.modelRegistry
      .streamSimple(
        model,
        {
          messages: [
            {
              role: "user",
              content: [{ type: "text", text }],
              timestamp: Date.now(),
            },
          ],
        },
        { signal, cacheRetention: "none", sessionId: uuidv7() },
      )
      .result();
  };
  return { authorPrompt: callModel, summarize: callModel };
}

export default function registerFreehand(pi: ExtensionAPI) {
  const shellTool = platformShellTool();
  const disabledTools = disabledToolsFor(shellTool);
  const enablement = createEnablementState();

  let compactToolRegistered = false;
  let cliGuidelines: string[] = [];
  let sessionDate = localIsoDate();
  let removedTools: string[] = [];
  let addedPlatformShell = false;
  let addedCodemode = false;
  let policyApplied = false;

  const isCodemodeAvailable = () =>
    pi.getAllTools().some((tool) => tool.name === CODEMODE_TOOL_NAME && tool.exposure !== "hidden");

  const sessionSettingsOptions = (ctx: ExtensionContext) => ({
    cwd: ctx.cwd,
    projectTrusted: ctx.isProjectTrusted(),
  });

  const ensureCompactTool = () => {
    if (compactToolRegistered) {
      return;
    }
    registerCompactTool(pi, enablement.isFreehandEnabled);
    compactToolRegistered = true;
  };

  const restoreToolPolicy = () => {
    const restored = new Set(pi.getActiveTools());
    restored.delete(COMPACT_TOOL_NAME);
    if (addedPlatformShell) {
      restored.delete(shellTool);
    }
    if (addedCodemode) {
      restored.delete(CODEMODE_TOOL_NAME);
    }
    for (const name of removedTools) {
      restored.add(name);
    }
    pi.setActiveTools([...restored]);
    removedTools = [];
    addedPlatformShell = false;
    addedCodemode = false;
    policyApplied = false;
    cliGuidelines = [];
  };

  const applyToolPolicy = () => {
    if (enablement.isFreehandEnabled()) {
      ensureCompactTool();
      const current = pi.getActiveTools();
      const codemodeAvailable = isCodemodeAvailable();
      if (!policyApplied) {
        removedTools = current.filter((name) => disabledTools.has(name));
        addedPlatformShell = !current.includes(shellTool);
        addedCodemode = codemodeAvailable && !current.includes(CODEMODE_TOOL_NAME);
        policyApplied = true;
      } else {
        const tracked = new Set(removedTools);
        for (const name of current) {
          if (disabledTools.has(name) && !tracked.has(name)) {
            tracked.add(name);
            removedTools.push(name);
          }
        }
        if (!current.includes(shellTool)) {
          addedPlatformShell = true;
        }
        if (codemodeAvailable && !current.includes(CODEMODE_TOOL_NAME)) {
          addedCodemode = true;
        }
      }
      const next = current.filter((name) => !disabledTools.has(name));
      if (!next.includes(shellTool)) {
        next.push(shellTool);
      }
      if (!next.includes(COMPACT_TOOL_NAME)) {
        next.push(COMPACT_TOOL_NAME);
      }
      if (codemodeAvailable && !next.includes(CODEMODE_TOOL_NAME)) {
        next.push(CODEMODE_TOOL_NAME);
      }
      pi.setActiveTools(next);
      cliGuidelines = buildCliGuidelines(findInstalledClis(PREFERRED_CLIS), shellTool);
      return;
    }

    cliGuidelines = [];
    if (policyApplied) {
      restoreToolPolicy();
      return;
    }

    const current = pi.getActiveTools();
    if (current.includes(COMPACT_TOOL_NAME)) {
      pi.setActiveTools(current.filter((name) => name !== COMPACT_TOOL_NAME));
    }
  };

  enablement.initFromSettings();
  registerShellStatusLine(pi, enablement.isFreehandEnabled, shellTool);
  registerMeter(pi, enablement.isFreehandEnabled);
  if (enablement.isFreehandEnabled()) {
    ensureCompactTool();
  }

  pi.registerCommand("freehand", {
    description: "Enable or disable pi-freehand (for this folder, session, or globally)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("pi-freehand: run /freehand in an interactive session to use the menu.", "warning");
        return;
      }
      const choice = await ctx.ui.select("pi-freehand", menuOptions());
      if (choice === undefined) {
        return;
      }
      try {
        const result = enablement.applyMenuChoice(choice, sessionSettingsOptions(ctx));
        if (!result) {
          return;
        }
        applyToolPolicy();
        ctx.ui.notify(result.message, "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-freehand: ${message}`, "error");
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    enablement.resetSessionState(sessionSettingsOptions(ctx));
    sessionDate = localIsoDate();
    if (enablement.isFreehandEnabled()) {
      removedTools = [];
      addedPlatformShell = false;
      addedCodemode = false;
      policyApplied = false;
    }
    applyToolPolicy();
  });

  pi.on("session_tree", async () => {
    applyToolPolicy();
  });

  pi.on("session_shutdown", async (event) => {
    if (event.reason === "reload" && policyApplied) {
      restoreToolPolicy();
    }
  });

  pi.on("before_agent_start", async (event) => {
    if (!enablement.isFreehandEnabled()) {
      return;
    }
    const facts = {
      date: sessionDate,
      platform: process.platform,
      shellName: shellTool === "powershell" ? "PowerShell" : "bash",
    };
    const guidelines = buildPromptGuidelines(facts, cliGuidelines);
    const hasReadImageTool = event.systemPromptOptions.selectedTools.includes("read-image");
    event.systemPromptOptions.sections["file-editing"] = buildFileEditingSection(facts, { hasReadImageTool });
    if (event.systemPromptOptions.customPrompt) {
      event.systemPromptOptions.sections["pi-freehand"] = guidelines.map((rule) => `- ${rule}`).join("\n");
      return;
    }
    event.systemPromptOptions.promptGuidelines.push(...guidelines);
    for (const toolName of BUILT_IN_MANAGED_TOOLS) {
      event.systemPromptOptions.toolGuidelines[toolName] = [];
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!enablement.isFreehandEnabled()) {
      return undefined;
    }
    try {
      return await modelAuthoredCompaction(event, compactionDeps(ctx));
    } catch (error) {
      if (event.signal.aborted) {
        return { cancel: true };
      }
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Model-authored compaction failed (${message}); using pi's default compaction.`, "warning");
      return undefined;
    }
  });
}
