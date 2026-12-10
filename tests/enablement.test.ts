import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEnablementState,
  menuOptions,
  readEnabledFromSettings,
  writeEnabledToSettings,
} from "../src/enablement.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "enablement-test-"));
  tempDirs.push(dir);
  return dir;
}

function tempSettings(initialContent = "{}"): string {
  const path = join(createTempDir(), "settings.json");
  writeFileSync(path, initialContent, "utf8");
  return path;
}

const [enablePermanent, enableSession, disablePermanent, disableSession] = menuOptions();

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("read/write settings", () => {
  it("reads disabled by default when the key or file is missing", () => {
    const missing = join(createTempDir(), "settings.json");
    expect(readEnabledFromSettings(missing)).toBe(false);
    expect(readEnabledFromSettings(tempSettings('{"other": true}'))).toBe(false);
  });

  it("reads enabled only for freehand.enabled === true", () => {
    expect(readEnabledFromSettings(tempSettings('{"freehand": {"enabled": true}}'))).toBe(true);
    expect(readEnabledFromSettings(tempSettings('{"freehand": {"enabled": false}}'))).toBe(false);
    expect(readEnabledFromSettings(tempSettings('{"freehand": {"enabled": "true"}}'))).toBe(false);
    expect(readEnabledFromSettings(tempSettings('{"freehand": {"enabled": 1}}'))).toBe(false);
    expect(readEnabledFromSettings(tempSettings("null"))).toBe(false);
    expect(readEnabledFromSettings(tempSettings("[1, 2]"))).toBe(false);
    expect(readEnabledFromSettings(tempSettings("not json"))).toBe(false);
  });

  it("handles UTF-8 BOM when reading and writing settings", () => {
    const path = tempSettings('\uFEFF{"theme": "dark", "freehand": {"enabled": true}}');
    expect(readEnabledFromSettings(path)).toBe(true);
    writeEnabledToSettings(false, path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ theme: "dark", freehand: { enabled: false } });
  });

  it("writes the flag atomically while preserving unrelated keys and leaving no temp files", () => {
    const dir = createTempDir();
    const path = join(dir, "settings.json");
    writeFileSync(path, '{"theme": "dark", "freehand": {"note": "keep"}}', "utf8");
    writeEnabledToSettings(true, path);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expect(parsed.theme).toBe("dark");
    expect(parsed.freehand).toEqual({ note: "keep", enabled: true });
    expect(readEnabledFromSettings(path)).toBe(true);
    expect(readdirSync(dir)).toEqual(["settings.json"]);
  });

  it.skipIf(process.platform === "win32")("preserves symlinks and restrictive permissions when writing", () => {
    const targetDir = createTempDir();
    const targetPath = join(targetDir, "real-settings.json");
    writeFileSync(targetPath, '{"theme": "dark"}\n', "utf8");
    chmodSync(targetPath, 0o600);

    const linkDir = createTempDir();
    const linkPath = join(linkDir, "settings.json");
    symlinkSync(targetPath, linkPath);

    writeEnabledToSettings(true, linkPath);

    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(statSync(targetPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(targetPath, "utf8"))).toEqual({ theme: "dark", freehand: { enabled: true } });
    expect(readdirSync(targetDir)).toEqual(["real-settings.json"]);

    const danglingDir = createTempDir();
    const danglingLink = join(danglingDir, "settings.json");
    symlinkSync("nested/target.json", danglingLink);
    writeEnabledToSettings(true, danglingLink);
    expect(lstatSync(danglingLink).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(danglingDir, "nested", "target.json"), "utf8"))).toEqual({
      freehand: { enabled: true },
    });
  });

  it("throws and leaves the file untouched when settings.json is invalid JSON", () => {
    const path = tempSettings("{ not json");
    expect(() => writeEnabledToSettings(true, path)).toThrow();
    expect(readFileSync(path, "utf8")).toBe("{ not json");
  });

  it("throws and leaves the file untouched when the root is not an object", () => {
    const path = tempSettings("[1, 2]");
    expect(() => writeEnabledToSettings(true, path)).toThrow(/JSON object/);
    expect(readFileSync(path, "utf8")).toBe("[1, 2]");
  });

  it("throws on non-ENOENT read errors such as reading a directory", () => {
    const dirPath = join(createTempDir(), "settings.json");
    mkdirSync(dirPath);
    expect(() => writeEnabledToSettings(true, dirPath)).toThrow();
  });

  it("replaces a non-object freehand value", () => {
    const path = tempSettings('{"freehand": "yes"}');
    writeEnabledToSettings(true, path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ freehand: { enabled: true } });
  });

  it("creates missing parent directories and writes the file", () => {
    const path = join(createTempDir(), "nested", "dir", "settings.json");
    writeEnabledToSettings(true, path);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ freehand: { enabled: true } });
  });
});

describe("createEnablementState", () => {
  it("isolates session overrides across independent instances", () => {
    const path = tempSettings();
    const sessionA = createEnablementState();
    const sessionB = createEnablementState();
    sessionA.initFromSettings(path);
    sessionB.initFromSettings(path);

    sessionA.applyMenuChoice(enableSession, path);
    expect(sessionA.isFreehandEnabled()).toBe(true);
    expect(sessionB.isFreehandEnabled()).toBe(false);
  });

  it("initFromSettings clears any prior session override", () => {
    const path = tempSettings();
    const state = createEnablementState();
    state.applyMenuChoice(enableSession, path);
    expect(state.isFreehandEnabled()).toBe(true);
    state.initFromSettings(path);
    expect(state.isFreehandEnabled()).toBe(false);
  });

  it("enable permanently writes settings and enables the session", () => {
    const path = tempSettings();
    const state = createEnablementState();
    const result = state.applyMenuChoice(enablePermanent, path);
    expect(result?.message).toContain("enabled permanently");
    expect(readEnabledFromSettings(path)).toBe(true);
    expect(state.isFreehandEnabled()).toBe(true);
  });

  it("enable session-only activates without touching settings", () => {
    const path = tempSettings();
    const state = createEnablementState();
    state.applyMenuChoice(enableSession, path);
    expect(state.isFreehandEnabled()).toBe(true);
    expect(readEnabledFromSettings(path)).toBe(false);
  });

  it("disable permanently clears settings and the session", () => {
    const path = tempSettings();
    const state = createEnablementState();
    state.applyMenuChoice(enablePermanent, path);
    state.applyMenuChoice(disablePermanent, path);
    expect(readEnabledFromSettings(path)).toBe(false);
    expect(state.isFreehandEnabled()).toBe(false);
  });

  it("disable session-only wins until a reset", () => {
    const path = tempSettings();
    const state = createEnablementState();
    state.applyMenuChoice(enablePermanent, path);
    state.applyMenuChoice(disableSession, path);
    expect(state.isFreehandEnabled()).toBe(false);
    expect(readEnabledFromSettings(path)).toBe(true);
    state.resetSessionState(path);
    expect(state.isFreehandEnabled()).toBe(true);
  });

  it("leaves in-memory state unchanged on write failure and unknown menu choices", () => {
    const brokenPath = tempSettings("{ broken");
    const state = createEnablementState();
    expect(() => state.applyMenuChoice(enablePermanent, brokenPath)).toThrow();
    expect(state.isFreehandEnabled()).toBe(false);

    expect(state.applyMenuChoice("nonsense", brokenPath)).toBeUndefined();
    expect(state.isFreehandEnabled()).toBe(false);
  });
});
