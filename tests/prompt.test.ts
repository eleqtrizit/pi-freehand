import { describe, expect, it } from "vitest";
import { buildFileEditingSection, buildPromptGuidelines } from "../src/prompt.ts";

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

  it("names the platform shell and points file work at the file-editing section on Unix", () => {
    const guidelines = buildPromptGuidelines(FACTS).join("\n");
    expect(guidelines).toContain("bash is your one shell tool");
    expect(guidelines).toContain("shell commands for all file work");
    expect(guidelines).toContain("file-editing section");
    expect(guidelines).toContain("nohup");
  });

  it("uses PowerShell and Start-Process detach guidance on Windows", () => {
    const guidelines = buildPromptGuidelines({ ...FACTS, platform: "win32", shellName: "PowerShell" }).join("\n");
    expect(guidelines).toContain("PowerShell is your one shell tool");
    expect(guidelines).toContain("file-editing section");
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
    expect(guidelines).toContain("[file changes]");
    expect(guidelines).toContain(".tools/");
    expect(guidelines).toContain("AGENTS.md");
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

describe("buildFileEditingSection", () => {
  it("builds the bash-only file reading and editing section without read-image rule by default", () => {
    const section = buildFileEditingSection(FACTS);
    expect(section).toContain("## File Reading and Editing (bash-only mode)");
    expect(section).toContain("nl -ba <file> | sed -n '<start>,<end>p'");
    expect(section).toContain("python3 - <<'PYEOF'");
    expect(section).toContain("assert count == 1");
    expect(section).toContain("[file changes]");
    expect(section).not.toContain("difflib");
    expect(section).toContain("tmp.replace(p)");
    expect(section).toContain("/tmp");
    expect(section).not.toContain("read-image");
  });

  it("includes the read-image warning only when hasReadImageTool is true", () => {
    const unixSection = buildFileEditingSection(FACTS, { hasReadImageTool: true });
    expect(unixSection).toContain("Never call `read-image` on source code or text files; it is for images only.");

    const winSection = buildFileEditingSection(
      { ...FACTS, platform: "win32", shellName: "PowerShell" },
      { hasReadImageTool: true },
    );
    expect(winSection).toContain("Never call `read-image` on source code or text files; it is for images only.");
  });

  it("builds a PowerShell-only equivalent on Windows without POSIX commands", () => {
    const section = buildFileEditingSection({ ...FACTS, platform: "win32", shellName: "PowerShell" });
    expect(section).toContain("## File Reading and Editing (PowerShell-only mode)");
    expect(section).toContain("Get-Content");
    expect(section).toContain("Set-Content");
    expect(section).toContain("'@ | python -");
    expect(section).toContain("assert count == 1");
    expect(section).toContain("tmp.replace(p)");
    expect(section).toContain("$env:TEMP");
    expect(section).not.toContain("nl -ba");
    expect(section).not.toContain("<<'PYEOF'");
    expect(section).not.toContain("/tmp");
    expect(section).not.toContain("read-image");
  });
});
