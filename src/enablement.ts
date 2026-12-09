import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/**
 * Enablement state for pi-freehand. Disabled by default: nothing the
 * extension does takes effect until the user runs /freehand and picks enable.
 *
 * Permanent enablement lives in the "freehand" object of the global
 * settings.json ({"freehand": {"enabled": true}}), read at load and at every
 * session_start. A session override wins until the next session starts.
 * Manual edits to settings.json apply at the next session start.
 */

const ENABLE_LABEL = "Enable permanently (global settings.json)";
const ENABLE_SESSION_LABEL = "Enable for this session only";
const DISABLE_LABEL = "Disable permanently (global settings.json)";
const DISABLE_SESSION_LABEL = "Disable for this session only";

let settingsEnabled = false;
let sessionOverride: boolean | null = null;
let baselineTools: string[] | null = null;

function globalSettingsPath(): string {
  return join(getAgentDir(), "settings.json");
}

/** Reads the permanent flag from the global settings.json. */
export function readEnabledFromSettings(path: string = globalSettingsPath()): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { freehand?: { enabled?: boolean } };
    return parsed.freehand?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * Writes the permanent flag into the global settings.json, preserving every
 * other key. Throws when the existing file is unreadable, malformed, or not a
 * JSON object, so it is never overwritten; also throws when the write fails; the caller reports the error.
 */
export function writeEnabledToSettings(enabled: boolean, path: string = globalSettingsPath()): void {
  const parsed = readSettingsRoot(path);
  const existing = isPlainObject(parsed.freehand) ? parsed.freehand : {};
  parsed.freehand = { ...existing, enabled };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`);
  settingsEnabled = enabled;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSettingsRoot(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`${path} must contain a JSON object at the root.`);
  }
  return parsed;
}

/** Loads the permanent flag at extension load. */
export function initFromSettings(): void {
  settingsEnabled = readEnabledFromSettings();
}

/** True when pi-freehand's behavior is active right now. */
export function isFreehandEnabled(): boolean {
  return sessionOverride ?? settingsEnabled;
}

/** Applies a choice from the /freehand menu. Returns the user-facing result. */
export function applyMenuChoice(
  choice: string,
  settingsPath: string = globalSettingsPath(),
): { message: string; changed: boolean } | undefined {
  switch (choice) {
    case ENABLE_LABEL:
      writeEnabledToSettings(true, settingsPath);
      sessionOverride = true;
      return {
        message: "pi-freehand enabled permanently (written to global settings.json).",
        changed: true,
      };
    case ENABLE_SESSION_LABEL:
      sessionOverride = true;
      return { message: "pi-freehand enabled for this session only.", changed: true };
    case DISABLE_LABEL:
      writeEnabledToSettings(false, settingsPath);
      sessionOverride = false;
      return { message: "pi-freehand disabled permanently (written to global settings.json).", changed: true };
    case DISABLE_SESSION_LABEL:
      sessionOverride = false;
      return { message: "pi-freehand disabled for this session only.", changed: true };
    default:
      return undefined;
  }
}

/** The /freehand menu choices. */
export function menuOptions(): string[] {
  return [ENABLE_LABEL, ENABLE_SESSION_LABEL, DISABLE_LABEL, DISABLE_SESSION_LABEL];
}

/** Captures pi's untouched active-tool list once per process, for disable restores. */
export function captureBaselineTools(active: string[]): void {
  if (baselineTools === null) {
    baselineTools = [...active];
  }
}

/** The untouched active-tool list; falls back to the given list before capture. */
export function baselineToolsOr(active: string[]): string[] {
  return baselineTools ?? active;
}

/** Resets session-scoped state: called at every session_start. */
export function resetSessionState(settingsPath: string = globalSettingsPath()): void {
  settingsEnabled = readEnabledFromSettings(settingsPath);
  sessionOverride = null;
}
