import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Auto-detected CLI guidance: scans PATH once per session and emits bullets
 * telling the model which preferred CLIs are installed, so it picks fast
 * tools (rg over grep, fd over find) instead of probing and missing.
 */

/** Every CLI worth announcing; detection stops at the first hit per group. */
export const PREFERRED_CLIS = ["rg", "fd", "fdfind", "jq", "yq", "sd", "tree"] as const;

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function executableBenches(name: string, dir: string): string[] {
  return process.platform === "win32"
    ? [join(dir, name), join(dir, `${name}.exe`), join(dir, `${name}.cmd`), join(dir, `${name}.bat`)]
    : [join(dir, name)];
}

/**
 * Finds which of `names` are executable on the PATH. `pathDirs` is injectable
 * for tests; it defaults to the process PATH.
 */
export function findInstalledClis(names: readonly string[], pathDirs?: string[]): Set<string> {
  const dirs = pathDirs ?? process.env.PATH?.split(delimiter) ?? [];
  const installed = new Set<string>();
  for (const name of names) {
    const found = dirs.some((dir) => dir && executableBenches(name, dir).some(isExecutable));
    if (found) {
      installed.add(name);
    }
  }
  return installed;
}

/**
 * Builds the guidance bullets for the installed set. The grep and find groups
 * carry their fallback in the bullet, as the maintainer specified; the rest
 * announce presence of a useful tool.
 */
export function buildCliGuidelines(installed: Set<string>): string[] {
  const bullets: string[] = [];
  if (installed.has("rg")) {
    bullets.push("Use ripgrep (rg) as the grep tool, else grep");
  }
  if (installed.has("fd")) {
    bullets.push("Use fd as the find tool, else find");
  } else if (installed.has("fdfind")) {
    bullets.push("Use fdfind as the find tool, else find");
  }
  if (installed.has("jq")) {
    bullets.push("jq is installed for JSON processing");
  }
  if (installed.has("yq")) {
    bullets.push("yq is installed for YAML processing");
  }
  if (installed.has("sd")) {
    bullets.push("Use sd as the sed alternative for find-and-replace");
  }
  if (installed.has("tree")) {
    bullets.push("tree is installed for directory overviews");
  }
  return bullets;
}
