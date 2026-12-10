import { describe, expect, it } from "vitest";
import { buildPromptGuidelines } from "../src/prompt.ts";

const FACTS = {
  date: "2026-12-09",
  platform: "darwin",
  shellName: "bash",
};

describe("buildPromptGuidelines", () => {
  it("states the date and platform facts", () => {
    const guidelines = buildPromptGuidelines(FACTS);
    expect(guidelines.some((rule) => rule.includes("Today is 2026-12-09"))).toBe(true);
    expect(guidelines.some((rule) => rule.includes("darwin"))).toBe(true);
  });

  it("names the platform shell and points file work at POSIX shell examples on Unix", () => {
    const guidelines = buildPromptGuidelines(FACTS).join("\n");
    expect(guidelines).toContain("bash is your one shell tool");
    expect(guidelines).toContain("shell commands for all file work");
    expect(guidelines).toContain("cat, sed, ls, grep");
    expect(guidelines).toContain("nohup");
  });

  it("uses PowerShell commands and Start-Process detach guidance on Windows", () => {
    const guidelines = buildPromptGuidelines({ ...FACTS, platform: "win32", shellName: "PowerShell" }).join("\n");
    expect(guidelines).toContain("PowerShell is your one shell tool");
    expect(guidelines).toContain("Get-Content, Set-Content, Get-ChildItem, Select-String");
    expect(guidelines).toContain("Start-Process");
    expect(guidelines).not.toContain("Start-Job");
    expect(guidelines).not.toContain("nohup");
  });

  it("describes the compact tool, its never-stored instructions, and the per-run meter", () => {
    const guidelines = buildPromptGuidelines(FACTS).join("\n");
    expect(guidelines).toContain("compact tool condenses earlier history");
    expect(guidelines).toContain("never stored");
    expect(guidelines).toContain("After each run you receive a [meter] line");
    expect(guidelines).toContain("[command took");
  });

  it("mentions that MCP and other-extension tools are active", () => {
    const guidelines = buildPromptGuidelines(FACTS).join("\n");
    expect(guidelines).toContain("MCP servers and other extensions");
  });

  it("carries the detected CLI bullets after the shell guidance", () => {
    const guidelines = buildPromptGuidelines(FACTS, ["Use ripgrep (rg) as the grep tool, else grep"]);
    expect(guidelines[1]).toContain("one shell tool");
    expect(guidelines[2]).toBe("Use ripgrep (rg) as the grep tool, else grep");
  });
});
