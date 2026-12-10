import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFileChangeTracker, formatUnifiedDiff } from "../src/file-changes.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-freehand-file-changes-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("formatUnifiedDiff", () => {
  it("returns empty string for identical content", () => {
    expect(formatUnifiedDiff("a.ts", "hello\n", "hello\n")).toBe("");
  });

  it("formats a unified diff with context lines", () => {
    const before = "line1\nline2\nline3\nline4\n";
    const after = "line1\nline2-edited\nline3\nline4\n";
    expect(formatUnifiedDiff("src/app.ts", before, after)).toBe(
      [
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1,4 +1,4 @@",
        " line1",
        "-line2",
        "+line2-edited",
        " line3",
        " line4",
      ].join("\n"),
    );
  });
});

describe("createFileChangeTracker", () => {
  it("reports diffs for modified existing files and ignores newly created files", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "existing.txt"), "alpha\nbeta\n");

    const tracker = createFileChangeTracker();
    tracker.captureBefore("call-1", dir);

    writeFileSync(join(dir, "existing.txt"), "alpha\ngamma\n");
    writeFileSync(join(dir, "created.txt"), "brand new\n");

    const diff = tracker.diffAfter("call-1", dir);
    expect(diff).toBeDefined();
    expect(diff).toContain("[file changes]");
    expect(diff).toContain("--- a/existing.txt");
    expect(diff).toContain("+++ b/existing.txt");
    expect(diff).toContain("-beta");
    expect(diff).toContain("+gamma");
    expect(diff).not.toContain("created.txt");
  });

  it("returns undefined when no existing files changed", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "stable.txt"), "same\n");

    const tracker = createFileChangeTracker();
    tracker.captureBefore("call-1", dir);
    writeFileSync(join(dir, "new-only.txt"), "new\n");

    expect(tracker.diffAfter("call-1", dir)).toBeUndefined();
  });

  it("skips ignored directories, binary files, and deleted files", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg.js"), "old\n");
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
    writeFileSync(join(dir, "gone.txt"), "bye\n");

    const tracker = createFileChangeTracker();
    tracker.captureBefore("call-1", dir);

    writeFileSync(join(dir, "node_modules", "pkg.js"), "new\n");
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0x00, 0x03, 0x04]));
    unlinkSync(join(dir, "gone.txt"));

    expect(tracker.diffAfter("call-1", dir)).toBeUndefined();
  });

  it("tracks consecutive edits against the latest snapshot", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "counter.txt"), "one\n");

    const tracker = createFileChangeTracker();
    tracker.captureBefore("call-1", dir);
    writeFileSync(join(dir, "counter.txt"), "two\n");
    const first = tracker.diffAfter("call-1", dir);
    expect(first).toContain("-one\n+two");

    tracker.captureBefore("call-2", dir);
    writeFileSync(join(dir, "counter.txt"), "three\n");
    const second = tracker.diffAfter("call-2", dir);
    expect(second).toContain("-two\n+three");
    expect(second).not.toContain("-one");
  });

  it("clears pending snapshots on reset", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "a\n");

    const tracker = createFileChangeTracker();
    tracker.captureBefore("call-1", dir);
    tracker.reset();
    writeFileSync(join(dir, "file.txt"), "b\n");

    expect(tracker.diffAfter("call-1", dir)).toBeUndefined();
  });
});
