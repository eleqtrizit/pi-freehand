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
  projectSettingsPath,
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

const [enableFolder, enableSession, enableGlobal, disableFolder, disableSession, disableGlobal] = menuOptions();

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

describe("menuOptions", () => {
  it("lists folder, session, and global choices for enable and disable", () => {
    expect(menuOptions()).toEqual([
      "Enable permanently for this folder (./.pi/settings.json)",
      "Enable temporarily for this session",
      "Enable permanently globally (~/.pi/agent/settings.json)",
      "Disable permanently for this folder (./.pi/settings.json)",
      "Disable temporarily for this session",
      "Disable permanently globally (~/.pi/agent/settings.json)",
    ]);
  });
});

describe("createEnablementState", () => {
  it("isolates session overrides across independent instances", () => {
    const globalPath = tempSettings();
    const sessionA = createEnablementState();
    const sessionB = createEnablementState();
    sessionA.initFromSettings({ globalPath });
    sessionB.initFromSettings({ globalPath });

    sessionA.applyMenuChoice(enableSession, { globalPath });
    expect(sessionA.isFreehandEnabled()).toBe(true);
    expect(sessionB.isFreehandEnabled()).toBe(false);
  });

  it("initFromSettings clears any prior session override", () => {
    const globalPath = tempSettings();
    const state = createEnablementState();
    state.applyMenuChoice(enableSession, { globalPath });
    expect(state.isFreehandEnabled()).toBe(true);
    state.initFromSettings({ globalPath });
    expect(state.isFreehandEnabled()).toBe(false);
  });

  it("enable permanently globally writes global settings and enables the session", () => {
    const globalPath = tempSettings();
    const cwd = createTempDir();
    const state = createEnablementState();
    const result = state.applyMenuChoice(enableGlobal, { globalPath, cwd });
    expect(result?.message).toContain("enabled permanently globally");
    expect(readEnabledFromSettings(globalPath)).toBe(true);
    expect(existsSync(projectSettingsPath(cwd))).toBe(false);
    expect(state.isFreehandEnabled()).toBe(true);
  });

  it("enable and disable permanently for this folder write ./.pi/settings.json without touching global settings", () => {
    const globalPath = tempSettings();
    const cwd = createTempDir();
    const folderPath = projectSettingsPath(cwd);
    const state = createEnablementState();

    const enableResult = state.applyMenuChoice(enableFolder, { globalPath, cwd });
    expect(enableResult?.message).toContain("enabled permanently for this folder");
    expect(readEnabledFromSettings(folderPath)).toBe(true);
    expect(readEnabledFromSettings(globalPath)).toBe(false);
    expect(state.isFreehandEnabled()).toBe(true);

    const disableResult = state.applyMenuChoice(disableFolder, { globalPath, cwd });
    expect(disableResult?.message).toContain("disabled permanently for this folder");
    expect(readEnabledFromSettings(folderPath)).toBe(false);
    expect(state.isFreehandEnabled()).toBe(false);
  });

  it("gives folder ./.pi/settings.json precedence over global settings when trusted, and falls back to global when unset", () => {
    const globalPath = tempSettings('{"freehand": {"enabled": true}}');
    const cwd = createTempDir();
    const folderPath = projectSettingsPath(cwd);
    const state = createEnablementState();

    state.resetSessionState({ globalPath, cwd, projectTrusted: true });
    expect(state.isFreehandEnabled()).toBe(true);

    writeEnabledToSettings(false, folderPath);
    state.resetSessionState({ globalPath, cwd, projectTrusted: true });
    expect(state.isFreehandEnabled()).toBe(false);

    writeFileSync(folderPath, '{"freehand": {"enabled": "not-bool"}}\n', "utf8");
    state.resetSessionState({ globalPath, cwd, projectTrusted: true });
    expect(state.isFreehandEnabled()).toBe(true);

    writeEnabledToSettings(false, globalPath);
    writeEnabledToSettings(true, folderPath);
    state.resetSessionState({ globalPath, cwd, projectTrusted: true });
    expect(state.isFreehandEnabled()).toBe(true);
  });

  it("ignores folder ./.pi/settings.json when projectTrusted is false and warns on folder writes", () => {
    const globalPath = tempSettings('{"freehand": {"enabled": false}}');
    const cwd = createTempDir();
    const folderPath = projectSettingsPath(cwd);
    writeEnabledToSettings(true, folderPath);

    const state = createEnablementState();
    state.resetSessionState({ globalPath, cwd, projectTrusted: false });
    expect(state.isFreehandEnabled()).toBe(false);

    const result = state.applyMenuChoice(enableFolder, { globalPath, cwd, projectTrusted: false });
    expect(result?.message).toContain("Trust this project");
    expect(state.isFreehandEnabled()).toBe(true);
    expect(readEnabledFromSettings(folderPath)).toBe(true);
  });

  it("enable session-only activates without touching global or folder settings", () => {
    const globalPath = tempSettings();
    const cwd = createTempDir();
    const state = createEnablementState();
    state.applyMenuChoice(enableSession, { globalPath, cwd });
    expect(state.isFreehandEnabled()).toBe(true);
    expect(readEnabledFromSettings(globalPath)).toBe(false);
    expect(existsSync(projectSettingsPath(cwd))).toBe(false);
  });

  it("disable permanently globally clears settings and the session", () => {
    const globalPath = tempSettings();
    const state = createEnablementState();
    state.applyMenuChoice(enableGlobal, { globalPath });
    state.applyMenuChoice(disableGlobal, { globalPath });
    expect(readEnabledFromSettings(globalPath)).toBe(false);
    expect(state.isFreehandEnabled()).toBe(false);
  });

  it("disable session-only wins until a reset", () => {
    const globalPath = tempSettings();
    const state = createEnablementState();
    state.applyMenuChoice(enableGlobal, { globalPath });
    state.applyMenuChoice(disableSession, { globalPath });
    expect(state.isFreehandEnabled()).toBe(false);
    expect(readEnabledFromSettings(globalPath)).toBe(true);
    state.resetSessionState({ globalPath });
    expect(state.isFreehandEnabled()).toBe(true);
  });

  it("leaves in-memory state unchanged on write failure and unknown menu choices", () => {
    const brokenPath = tempSettings("{ broken");
    const state = createEnablementState();
    expect(() => state.applyMenuChoice(enableGlobal, { globalPath: brokenPath })).toThrow();
    expect(state.isFreehandEnabled()).toBe(false);

    expect(state.applyMenuChoice("nonsense", { globalPath: brokenPath })).toBeUndefined();
    expect(state.isFreehandEnabled()).toBe(false);
  });
});
