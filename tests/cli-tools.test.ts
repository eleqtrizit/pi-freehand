import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCliGuidelines, findInstalledClis, PREFERRED_CLIS } from "../src/cli-tools.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cli-tools-test-"));
  tempDirs.push(dir);
  return dir;
}

function executableFilename(name: string): string {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

function stubBin(names: string[]): string {
  const dir = createTempDir();
  for (const name of names) {
    const file = join(dir, executableFilename(name));
    writeFileSync(file, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
    if (process.platform !== "win32") {
      chmodSync(file, 0o755);
    }
  }
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("findInstalledClis", () => {
  it("finds executables across injected PATH directories and skips empty entries", () => {
    const dirA = stubBin(["rg"]);
    const dirB = stubBin(["fd", "jq"]);
    const installed = findInstalledClis(["rg", "fdfind", "fd", "jq", "tree"], ["", dirA, "   ", dirB]);
    expect([...installed].sort()).toEqual(["fd", "jq", "rg"]);
  });

  it("finds nothing on an empty PATH", () => {
    expect(findInstalledClis(PREFERRED_CLIS, []).size).toBe(0);
  });

  it("ignores directories with the same name as a CLI", () => {
    const dir = createTempDir();
    mkdirSync(join(dir, executableFilename("rg")));
    expect(findInstalledClis(["rg"], [dir]).size).toBe(0);
  });

  it.skipIf(process.platform === "win32")("ignores non-executable files on POSIX", () => {
    const dir = createTempDir();
    const file = join(dir, "rg");
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o644);
    expect(findInstalledClis(["rg"], [dir]).size).toBe(0);
  });

  it("finds tools from process.env.PATH and pi's managed agent bin directory", () => {
    const agentDir = createTempDir();
    const managedBin = join(agentDir, "bin");
    mkdirSync(managedBin, { recursive: true });
    const managedFd = join(managedBin, executableFilename("fd"));
    writeFileSync(managedFd, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
    if (process.platform !== "win32") {
      chmodSync(managedFd, 0o755);
    }

    const pathDir = stubBin(["rg"]);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.stubEnv("PATH", ["", pathDir].join(delimiter));
    if (process.platform === "win32") {
      vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
    }

    const installed = findInstalledClis(PREFERRED_CLIS);
    expect([...installed].sort()).toEqual(["fd", "rg"]);
  });

  it("handles Windows PATHEXT, quoted whitespace PATH entries, and excludes built-in tree.com", () => {
    const dir = createTempDir();
    writeFileSync(join(dir, "rg.exe"), "");
    writeFileSync(join(dir, "fd.ps1"), "");
    writeFileSync(join(dir, "tree.com"), "");
    mkdirSync(join(dir, "jq.exe"));

    const installed = findInstalledClis(["rg", "fd", "jq", "tree"], ['"   "', `"${dir}"`], {
      platform: "win32",
      pathExt: ".COM;.EXE",
    });
    expect([...installed].sort()).toEqual(["fd", "rg"]);

    writeFileSync(join(dir, "tree.exe"), "");
    const withTreeExe = findInstalledClis(["tree"], [dir], { platform: "win32", pathExt: ".COM;.EXE" });
    expect([...withTreeExe]).toEqual(["tree"]);
  });

  it("returns empty set when PATH is unset and managed bin is empty", () => {
    const agentDir = createTempDir();
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.stubEnv("PATH", "");
    expect(findInstalledClis(PREFERRED_CLIS).size).toBe(0);
  });
});

describe("buildCliGuidelines", () => {
  it("emits POSIX fallback bullets for bash", () => {
    const bullets = buildCliGuidelines(new Set(["rg", "fd", "sd"]), "bash");
    expect(bullets).toContain("Use ripgrep (rg) as the grep tool, else grep");
    expect(bullets).toContain("Use fd as the find tool, else find");
    expect(bullets).toContain("Use sd as the sed alternative for find-and-replace");
  });

  it("emits PowerShell fallback bullets for powershell", () => {
    const bullets = buildCliGuidelines(new Set(["rg", "fd", "sd"]), "powershell");
    expect(bullets).toContain("Use ripgrep (rg) for text search, else Select-String");
    expect(bullets).toContain("Use fd for file search, else Get-ChildItem");
    expect(bullets).toContain("sd is installed for find-and-replace");
    expect(bullets.join("\n")).not.toContain("else grep");
    expect(bullets.join("\n")).not.toContain("else find");
    expect(bullets.join("\n")).not.toContain("sed");
  });

  it("prefers fd over fdfind on both shells", () => {
    expect(buildCliGuidelines(new Set(["fdfind"]), "bash")).toContain("Use fdfind as the find tool, else find");
    expect(buildCliGuidelines(new Set(["fdfind"]), "powershell")).toContain(
      "Use fdfind for file search, else Get-ChildItem",
    );
    const bashBoth = buildCliGuidelines(new Set(["fd", "fdfind"]), "bash");
    expect(bashBoth).toContain("Use fd as the find tool, else find");
    expect(bashBoth.join("\n")).not.toContain("fdfind");

    const psBoth = buildCliGuidelines(new Set(["fd", "fdfind"]), "powershell");
    expect(psBoth).toContain("Use fd for file search, else Get-ChildItem");
    expect(psBoth.join("\n")).not.toContain("fdfind");
  });

  it("announces the processing and overview tools when present", () => {
    const bullets = buildCliGuidelines(new Set(["jq", "yq", "tree"]), "bash");
    expect(bullets).toContain("jq is installed for JSON processing");
    expect(bullets).toContain("yq is installed for YAML processing");
    expect(bullets).toContain("tree is installed for directory overviews");
  });

  it("emits no bullets when nothing matching is installed", () => {
    expect(buildCliGuidelines(new Set(["grep", "find", "sed"]), "bash")).toEqual([]);
  });
});
