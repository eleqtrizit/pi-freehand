import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const ENABLE_LABEL = "Enable permanently (global settings.json)";
const ENABLE_SESSION_LABEL = "Enable for this session only";
const DISABLE_LABEL = "Disable permanently (global settings.json)";
const DISABLE_SESSION_LABEL = "Disable for this session only";

export interface EnablementState {
  initFromSettings(path?: string): void;
  isFreehandEnabled(): boolean;
  applyMenuChoice(choice: string, settingsPath?: string): { message: string } | undefined;
  resetSessionState(settingsPath?: string): void;
}

function globalSettingsPath(): string {
  return join(getAgentDir(), "settings.json");
}

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function readSettingsRoot(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return {};
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(stripBom(raw));
  if (!isPlainObject(parsed)) {
    throw new Error(`${path} must contain a JSON object at the root.`);
  }
  return parsed;
}

function resolveTargetPath(path: string): { targetPath: string; existingMode?: number } {
  try {
    const targetPath = realpathSync(path);
    const mode = statSync(targetPath).mode & 0o777;
    return { targetPath, existingMode: mode };
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
  try {
    if (lstatSync(path).isSymbolicLink()) {
      return { targetPath: resolve(dirname(path), readlinkSync(path)) };
    }
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
  return { targetPath: path };
}

function writeFileAtomically(path: string, content: string): void {
  const { targetPath, existingMode } = resolveTargetPath(path);
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.settings.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, content, "utf8");
    if (existingMode !== undefined && process.platform !== "win32") {
      chmodSync(tempPath, existingMode);
    }
    renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {}
    throw error;
  }
}

export function readEnabledFromSettings(path: string = globalSettingsPath()): boolean {
  try {
    const parsed = JSON.parse(stripBom(readFileSync(path, "utf8"))) as { freehand?: { enabled?: unknown } };
    return isPlainObject(parsed) && isPlainObject(parsed.freehand) && parsed.freehand.enabled === true;
  } catch {
    return false;
  }
}

export function writeEnabledToSettings(enabled: boolean, path: string = globalSettingsPath()): void {
  const parsed = readSettingsRoot(path);
  const existing = isPlainObject(parsed.freehand) ? parsed.freehand : {};
  parsed.freehand = { ...existing, enabled };
  writeFileAtomically(path, `${JSON.stringify(parsed, null, 2)}\n`);
}

export function menuOptions(): string[] {
  return [ENABLE_LABEL, ENABLE_SESSION_LABEL, DISABLE_LABEL, DISABLE_SESSION_LABEL];
}

export function createEnablementState(): EnablementState {
  let settingsEnabled = false;
  let sessionOverride: boolean | null = null;

  return {
    initFromSettings(path: string = globalSettingsPath()): void {
      settingsEnabled = readEnabledFromSettings(path);
      sessionOverride = null;
    },

    isFreehandEnabled(): boolean {
      return sessionOverride ?? settingsEnabled;
    },

    applyMenuChoice(choice: string, settingsPath: string = globalSettingsPath()): { message: string } | undefined {
      switch (choice) {
        case ENABLE_LABEL:
          writeEnabledToSettings(true, settingsPath);
          settingsEnabled = true;
          sessionOverride = true;
          return {
            message: "pi-freehand enabled permanently (written to global settings.json).",
          };
        case ENABLE_SESSION_LABEL:
          sessionOverride = true;
          return { message: "pi-freehand enabled for this session only." };
        case DISABLE_LABEL:
          writeEnabledToSettings(false, settingsPath);
          settingsEnabled = false;
          sessionOverride = false;
          return { message: "pi-freehand disabled permanently (written to global settings.json)." };
        case DISABLE_SESSION_LABEL:
          sessionOverride = false;
          return { message: "pi-freehand disabled for this session only." };
        default:
          return undefined;
      }
    },

    resetSessionState(settingsPath: string = globalSettingsPath()): void {
      settingsEnabled = readEnabledFromSettings(settingsPath);
      sessionOverride = null;
    },
  };
}
