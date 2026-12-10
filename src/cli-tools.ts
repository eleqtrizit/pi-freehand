import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { platformShellTool } from "./shell.ts";

export const PREFERRED_CLIS = ["rg", "fd", "fdfind", "jq", "yq", "sd", "tree"] as const;

const DEFAULT_WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat", ".com", ".ps1"];

function windowsExtensions(pathExt: string | undefined = process.env.PATHEXT): string[] {
  const fromEnv =
    pathExt
      ?.split(";")
      .map((ext) => ext.trim().toLowerCase())
      .filter((ext) => ext.startsWith(".") && ext.length > 1) ?? [];
  const base = fromEnv.length > 0 ? fromEnv : DEFAULT_WINDOWS_EXTENSIONS;
  return [...new Set([...base, ".ps1"])];
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    try {
      accessSync(candidate, constants.F_OK);
    } catch {
      return false;
    }
    try {
      return !statSync(candidate).isDirectory();
    } catch {
      return true;
    }
  }
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizePathDir(dir: string, platform: NodeJS.Platform): string {
  const trimmed = dir.trim();
  if (platform === "win32" && trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function executableCandidates(name: string, dir: string, platform: NodeJS.Platform, winExts: string[]): string[] {
  if (platform === "win32") {
    const allowedExts = name === "tree" ? winExts.filter((ext) => ext !== ".com") : winExts;
    return allowedExts.map((ext) => join(dir, `${name}${ext}`));
  }
  return [join(dir, name)];
}

function defaultPathDirs(): string[] {
  const managedBin = join(getAgentDir(), "bin");
  const envDirs = process.env.PATH?.split(delimiter) ?? [];
  return [managedBin, ...envDirs];
}

export interface FindCliOptions {
  platform?: NodeJS.Platform;
  pathExt?: string;
}

export function findInstalledClis(
  names: readonly string[],
  pathDirs?: string[],
  options?: FindCliOptions,
): Set<string> {
  const platform = options?.platform ?? process.platform;
  const winExts = platform === "win32" ? windowsExtensions(options?.pathExt) : [];
  const dirs = (pathDirs ?? defaultPathDirs()).map((dir) => normalizePathDir(dir, platform)).filter(Boolean);
  const installed = new Set<string>();
  for (const name of names) {
    const found = dirs.some((dir) =>
      executableCandidates(name, dir, platform, winExts).some((candidate) => isExecutableFile(candidate, platform)),
    );
    if (found) {
      installed.add(name);
    }
  }
  return installed;
}

export function buildCliGuidelines(
  installed: Set<string>,
  shellTool: "bash" | "powershell" = platformShellTool(),
): string[] {
  const isPowerShell = shellTool === "powershell";
  const bullets: string[] = [];
  if (installed.has("rg")) {
    bullets.push(
      isPowerShell
        ? "Use ripgrep (rg) for text search, else Select-String"
        : "Use ripgrep (rg) as the grep tool, else grep",
    );
  }
  if (installed.has("fd")) {
    bullets.push(isPowerShell ? "Use fd for file search, else Get-ChildItem" : "Use fd as the find tool, else find");
  } else if (installed.has("fdfind")) {
    bullets.push(
      isPowerShell ? "Use fdfind for file search, else Get-ChildItem" : "Use fdfind as the find tool, else find",
    );
  }
  if (installed.has("jq")) {
    bullets.push("jq is installed for JSON processing");
  }
  if (installed.has("yq")) {
    bullets.push("yq is installed for YAML processing");
  }
  if (installed.has("sd")) {
    bullets.push(
      isPowerShell ? "sd is installed for find-and-replace" : "Use sd as the sed alternative for find-and-replace",
    );
  }
  if (installed.has("tree")) {
    bullets.push("tree is installed for directory overviews");
  }
  return bullets;
}
