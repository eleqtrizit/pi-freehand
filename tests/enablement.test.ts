import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMenuChoice,
  initFromSettings,
  isFreehandEnabled,
  menuOptions,
  readEnabledFromSettings,
  resetSessionState,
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
  resetSessionState(tempSettings());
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

  it("does not mutate live settingsEnabled when writing to a custom path", () => {
    const path = tempSettings();
    initFromSettings(path);
    expect(isFreehandEnabled()).toBe(false);
    writeEnabledToSettings(true, path);
    expect(isFreehandEnabled()).toBe(false);
    initFromSettings(path);
    expect(isFreehandEnabled()).toBe(true);
  });
});

describe("applyMenuChoice", () => {
  it("enable permanently writes settings and sets the session override", () => {
    const path = tempSettings();
    const result = applyMenuChoice(enablePermanent, path);
    expect(result?.changed).toBe(true);
    expect(readEnabledFromSettings(path)).toBe(true);
    expect(isFreehandEnabled()).toBe(true);
  });

  it("enable session-only activates without touching settings", () => {
    const path = tempSettings();
    applyMenuChoice(enableSession, path);
    expect(isFreehandEnabled()).toBe(true);
    expect(readEnabledFromSettings(path)).toBe(false);
  });

  it("disable permanently clears settings and the session", () => {
    const path = tempSettings();
    applyMenuChoice(enablePermanent, path);
    applyMenuChoice(disablePermanent, path);
    expect(readEnabledFromSettings(path)).toBe(false);
    expect(isFreehandEnabled()).toBe(false);
  });

  it("disable session-only wins until a reset", () => {
    const path = tempSettings();
    applyMenuChoice(enablePermanent, path);
    applyMenuChoice(disableSession);
    expect(isFreehandEnabled()).toBe(false);
    expect(readEnabledFromSettings(path)).toBe(true);
    resetSessionState(path);
    expect(isFreehandEnabled()).toBe(true);
  });

  it("an unknown choice changes nothing", () => {
    expect(applyMenuChoice("nonsense")).toBeUndefined();
  });
});
