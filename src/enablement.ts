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

const ENABLE_FOLDER_LABEL = "Enable permanently for this folder (./.pi/settings.json)";
const ENABLE_SESSION_LABEL = "Enable temporarily for this session";
const ENABLE_GLOBAL_LABEL = "Enable permanently globally (~/.pi/agent/settings.json)";
const DISABLE_FOLDER_LABEL = "Disable permanently for this folder (./.pi/settings.json)";
const DISABLE_SESSION_LABEL = "Disable temporarily for this session";
const DISABLE_GLOBAL_LABEL = "Disable permanently globally (~/.pi/agent/settings.json)";

interface EnablementSettingsOptions {
  globalPath?: string;
  projectPath?: string;
  cwd?: string;
  projectTrusted?: boolean;
}

export interface EnablementState {
  initFromSettings(options?: EnablementSettingsOptions): void;
  isFreehandEnabled(): boolean;
  applyMenuChoice(choice: string, options?: EnablementSettingsOptions): { message: string } | undefined;
  resetSessionState(options?: EnablementSettingsOptions): void;
}

function globalSettingsPath(): string {
  return join(getAgentDir(), "settings.json");
}

export function projectSettingsPath(cwd: string): string {
  return join(cwd, ".pi", "settings.json");
}

function resolveGlobalPath(options?: EnablementSettingsOptions): string {
  return options?.globalPath ?? globalSettingsPath();
}

function resolveProjectPath(options?: EnablementSettingsOptions): string | undefined {
  if (options?.projectPath !== undefined) {
    return options.projectPath;
  }
  if (options?.cwd !== undefined) {
    return projectSettingsPath(options.cwd);
  }
  return undefined;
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

function readEnabledFlagFromSettings(path: string): boolean | undefined {
  try {
    const parsed = JSON.parse(stripBom(readFileSync(path, "utf8"))) as { freehand?: { enabled?: unknown } };
    if (isPlainObject(parsed) && isPlainObject(parsed.freehand) && typeof parsed.freehand.enabled === "boolean") {
      return parsed.freehand.enabled;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function readEnabledFromSettings(path: string = globalSettingsPath()): boolean {
  return readEnabledFlagFromSettings(path) === true;
}

function resolveEnabledFromSettings(options?: EnablementSettingsOptions): boolean {
  const projectPath = resolveProjectPath(options);
  if (projectPath !== undefined && options?.projectTrusted !== false) {
    const projectValue = readEnabledFlagFromSettings(projectPath);
    if (projectValue !== undefined) {
      return projectValue;
    }
  }
  return readEnabledFlagFromSettings(resolveGlobalPath(options)) === true;
}

export function writeEnabledToSettings(enabled: boolean, path: string = globalSettingsPath()): void {
  const parsed = readSettingsRoot(path);
  const existing = isPlainObject(parsed.freehand) ? parsed.freehand : {};
  parsed.freehand = { ...existing, enabled };
  writeFileAtomically(path, `${JSON.stringify(parsed, null, 2)}\n`);
}

export function menuOptions(): string[] {
  return [
    ENABLE_FOLDER_LABEL,
    ENABLE_SESSION_LABEL,
    ENABLE_GLOBAL_LABEL,
    DISABLE_FOLDER_LABEL,
    DISABLE_SESSION_LABEL,
    DISABLE_GLOBAL_LABEL,
  ];
}

export function createEnablementState(): EnablementState {
  let settingsEnabled = false;
  let sessionOverride: boolean | null = null;

  return {
    initFromSettings(options?: EnablementSettingsOptions): void {
      settingsEnabled = resolveEnabledFromSettings(options);
      sessionOverride = null;
    },

    isFreehandEnabled(): boolean {
      return sessionOverride ?? settingsEnabled;
    },

    applyMenuChoice(choice: string, options?: EnablementSettingsOptions): { message: string } | undefined {
      const untrustedSuffix =
        options?.projectTrusted === false
          ? " Trust this project for it to apply automatically on future sessions."
          : "";
      switch (choice) {
        case ENABLE_FOLDER_LABEL: {
          const target = resolveProjectPath(options) ?? projectSettingsPath(process.cwd());
          writeEnabledToSettings(true, target);
          settingsEnabled = true;
          sessionOverride = true;
          return {
            message: `pi-freehand enabled permanently for this folder (written to ./.pi/settings.json).${untrustedSuffix}`,
          };
        }
        case ENABLE_SESSION_LABEL:
          sessionOverride = true;
          return { message: "pi-freehand enabled temporarily for this session." };
        case ENABLE_GLOBAL_LABEL:
          writeEnabledToSettings(true, resolveGlobalPath(options));
          settingsEnabled = true;
          sessionOverride = true;
          return {
            message: "pi-freehand enabled permanently globally (written to ~/.pi/agent/settings.json).",
          };
        case DISABLE_FOLDER_LABEL: {
          const target = resolveProjectPath(options) ?? projectSettingsPath(process.cwd());
          writeEnabledToSettings(false, target);
          settingsEnabled = false;
          sessionOverride = false;
          return {
            message: `pi-freehand disabled permanently for this folder (written to ./.pi/settings.json).${untrustedSuffix}`,
          };
        }
        case DISABLE_SESSION_LABEL:
          sessionOverride = false;
          return { message: "pi-freehand disabled temporarily for this session." };
        case DISABLE_GLOBAL_LABEL:
          writeEnabledToSettings(false, resolveGlobalPath(options));
          settingsEnabled = false;
          sessionOverride = false;
          return {
            message: "pi-freehand disabled permanently globally (written to ~/.pi/agent/settings.json).",
          };
        default:
          return undefined;
      }
    },

    resetSessionState(options?: EnablementSettingsOptions): void {
      settingsEnabled = resolveEnabledFromSettings(options);
      sessionOverride = null;
    },
  };
}
