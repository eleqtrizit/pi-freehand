import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { platformShellTool } from "../../src/shell.ts";
import {
  declaredToolNames,
  EXTENSION_ENTRY,
  type FakeLlmServer,
  startFakeLlmServer,
  writeAgentConfig,
} from "./helpers.ts";

const PI_CLI_ENTRY = resolve(
  process.cwd(),
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "cli.js",
);

const servers: FakeLlmServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await server.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runPiCli(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<CliRunResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [PI_CLI_ENTRY, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.once("error", rejectRun);
    child.once("close", (exitCode) => {
      resolveRun({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

describe("pi CLI subprocess E2E", () => {
  it("loads pi-freehand via -e, executes shell + deferred compact in json mode, awaits compaction before exit, and keeps the prompt off disk", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pi-freehand-cli-e2e-"));
    tempDirs.push(rootDir);
    const cwd = join(rootDir, "workspace");
    const agentDir = join(rootDir, "agent");
    const sessionFile = join(rootDir, "session.jsonl");
    mkdirSync(cwd, { recursive: true });

    const llm = await startFakeLlmServer();
    servers.push(llm);
    writeAgentConfig(agentDir, llm.baseUrl, {
      freehandEnabled: true,
      keepRecentTokens: 1,
    });

    const shell = platformShellTool();
    const shellCommand = shell === "powershell" ? "Write-Output cli-e2e-shell-ok" : "echo cli-e2e-shell-ok";

    llm.enqueue(
      {
        type: "message",
        toolCalls: [{ id: "cli-call-1", name: shell, arguments: { command: shellCommand } }],
      },
      {
        type: "message",
        toolCalls: [{ id: "cli-call-2", name: "compact", arguments: {} }],
      },
      {
        type: "message",
        text: "finishing turn to trigger deferred compaction",
      },
      {
        type: "message",
        text: "CLI_E2E_SECRET_PROMPT_DO_NOT_STORE",
      },
      {
        type: "message",
        text: "CLI_E2E_MODEL_SUMMARY",
      },
      {
        type: "message",
        text: "CLI_E2E_ALL_DONE",
      },
    );

    const result = await runPiCli(
      [
        "-e",
        EXTENSION_ENTRY,
        "--mode",
        "json",
        "--session",
        sessionFile,
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "Run shell then compact",
      ],
      cwd,
      {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
      },
    );

    expect(result.exitCode, result.stderr).toBe(0);

    const events = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(events.some((event) => event.type === "compaction_start")).toBe(true);
    const compactionEnd = events.find((event) => event.type === "compaction_end") as
      | { aborted?: boolean; result?: { summary?: string } }
      | undefined;
    expect(compactionEnd?.aborted).toBe(false);
    expect(compactionEnd?.result?.summary).toBe("CLI_E2E_MODEL_SUMMARY");
    expect(result.stdout).toContain("CLI_E2E_ALL_DONE");

    const sessionJsonl = readFileSync(sessionFile, "utf8");
    expect(sessionJsonl).toContain("CLI_E2E_MODEL_SUMMARY");
    expect(sessionJsonl).not.toContain("CLI_E2E_SECRET_PROMPT_DO_NOT_STORE");
  }, 30_000);

  it("enables from trusted ./.pi/settings.json and forces builtin:codemode active in real CLI runs", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "pi-freehand-cli-codemode-"));
    tempDirs.push(rootDir);
    const cwd = join(rootDir, "workspace");
    const agentDir = join(rootDir, "agent");
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), '{"freehand": {"enabled": true}}\n', "utf8");

    const llm = await startFakeLlmServer();
    servers.push(llm);
    writeAgentConfig(agentDir, llm.baseUrl, { freehandEnabled: false });
    llm.enqueue({ type: "message", text: "CLI_CODEMODE_OK" });

    const result = await runPiCli(
      [
        "--approve",
        "-e",
        "builtin:codemode",
        "-e",
        EXTENSION_ENTRY,
        "--mode",
        "json",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "Confirm active tools",
      ],
      cwd,
      {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
      },
    );

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("CLI_CODEMODE_OK");
    expect(llm.requests).toHaveLength(1);
    expect(declaredToolNames(llm.requests[0])).toEqual([platformShellTool(), "compact", "codemode"]);
  }, 30_000);
});
