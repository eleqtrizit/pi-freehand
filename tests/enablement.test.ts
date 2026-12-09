import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMenuChoice,
  baselineToolsOr,
  captureBaselineTools,
  isFreehandEnabled,
  menuOptions,
  readEnabledFromSettings,
  resetSessionState,
  writeEnabledToSettings,
} from "../src/enablement.ts";

function tempSettings(initialContent = "{}"): string {
  const dir = mkdtempSync(join(tmpdir(), "enablement-test-"));
  const path = join(dir, "settings.json");
  writeFileSync(path, initialContent);
  return path;
}

const [enablePermanent, enableSession, disablePermanent, disableSession] = menuOptions();

afterEach(() => {
  resetSessionState(tempSettings());
});

describe("read/write settings", () => {
  it("reads disabled by default when the key or file is missing", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "enablement-test-")), "settings.json");
    expect(readEnabledFromSettings(missing)).toBe(false);
    expect(readEnabledFromSettings(tempSettings('{"other": true}'))).toBe(false);
  });

  it("reads enabled only for freehand.enabled === true", () => {
    expect(readEnabledFromSettings(tempSettings('{"freehand": {"enabled": true}}'))).toBe(true);
    expect(readEnabledFromSettings(tempSettings('{"freehand": {"enabled": false}}'))).toBe(false);
    expect(readEnabledFromSettings(tempSettings("not json"))).toBe(false);
  });

  it("writes the flag while preserving unrelated keys", () => {
    const path = tempSettings('{"theme": "dark", "freehand": {"note": "keep"}}');
    writeEnabledToSettings(true, path);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expect(parsed.theme).toBe("dark");
    expect(parsed.freehand).toEqual({ note: "keep", enabled: true });
    expect(readEnabledFromSettings(path)).toBe(true);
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

describe("baseline tools", () => {
  it("falls back to the given list before any capture", () => {
    expect(baselineToolsOr(["fallback"])).toEqual(["fallback"]);
  });

  it("captures only the first snapshot", () => {
    captureBaselineTools(["bash", "read", "edit"]);
    captureBaselineTools(["bash"]);
    expect(baselineToolsOr(["whatever"])).toEqual(["bash", "read", "edit"]);
  });
});
