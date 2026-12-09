import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCliGuidelines, findInstalledClis, PREFERRED_CLIS } from "../src/cli-tools.ts";

/** Creates a temp directory containing executable stub files with the given names. */
function stubBin(names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "cli-tools-test-"));
  for (const name of names) {
    const file = join(dir, name);
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o755);
  }
  return dir;
}

describe("findInstalledClis", () => {
  it("finds executables on the injected PATH directories", () => {
    const dir = stubBin(["rg", "fd", "jq"]);
    const installed = findInstalledClis(["rg", "fdfind", "fd", "jq", "tree"], [dir]);
    expect([...installed].sort()).toEqual(["fd", "jq", "rg"]);
  });

  it("finds nothing on an empty PATH", () => {
    expect(findInstalledClis(PREFERRED_CLIS, []).size).toBe(0);
  });

  it("finds the real tools from this machine's PATH", () => {
    const installed = findInstalledClis(PREFERRED_CLIS);
    expect(installed.has("rg")).toBe(true);
  });
});

describe("buildCliGuidelines", () => {
  it("emits the rg-over-grep bullet with its fallback when rg is installed", () => {
    const bullets = buildCliGuidelines(new Set(["rg"]));
    expect(bullets).toContain("Use ripgrep (rg) as the grep tool, else grep");
  });

  it("prefers fd but falls back to the fdfind spelling", () => {
    expect(buildCliGuidelines(new Set(["fd"]))).toContain("Use fd as the find tool, else find");
    expect(buildCliGuidelines(new Set(["fdfind"]))).toContain("Use fdfind as the find tool, else find");
    expect(buildCliGuidelines(new Set(["fd", "fdfind"])).filter((b) => b.includes("find tool"))).toHaveLength(1);
  });

  it("announces the processing and overview tools when present", () => {
    const bullets = buildCliGuidelines(new Set(["jq", "yq", "sd", "tree"]));
    expect(bullets).toContain("jq is installed for JSON processing");
    expect(bullets).toContain("yq is installed for YAML processing");
    expect(bullets).toContain("Use sd as the sed alternative for find-and-replace");
    expect(bullets).toContain("tree is installed for directory overviews");
  });

  it("emits no bullets when nothing matching is installed", () => {
    expect(buildCliGuidelines(new Set(["grep", "find", "sed"]))).toEqual([]);
  });
});
