import { type BigIntStats, type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".cache",
  "dist",
  "build",
  "target",
]);

const MAX_TRACKED_FILES = 5_000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_DIFF_CHARS = 12_000;
const MAX_DIFF_LINES = 4_000;
const CONTEXT_LINES = 3;

interface FileSnapshot {
  mtimeNs: bigint;
  size: bigint;
  content: string | null;
}

type SnapshotMap = Map<string, FileSnapshot>;

interface DiffOp {
  kind: "equal" | "delete" | "insert";
  line: string;
}

function toPosixPath(pathValue: string): string {
  return sep === "/" ? pathValue : pathValue.split(sep).join("/");
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 8_192);
  for (let index = 0; index < sampleLength; index += 1) {
    if (buffer[index] === 0) {
      return true;
    }
  }
  return false;
}

function readTextContent(filePath: string, size: bigint): string | null {
  if (size > BigInt(MAX_FILE_BYTES)) {
    return null;
  }
  try {
    const buffer = readFileSync(filePath);
    if (isBinaryBuffer(buffer)) {
      return null;
    }
    return buffer.toString("utf8");
  } catch {
    return null;
  }
}

function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function computeLineDiff(beforeLines: string[], afterLines: string[]): DiffOp[] {
  const m = beforeLines.length;
  const n = afterLines.length;

  let prefix = 0;
  while (prefix < m && prefix < n && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (suffix < m - prefix && suffix < n - prefix && beforeLines[m - 1 - suffix] === afterLines[n - 1 - suffix]) {
    suffix += 1;
  }

  const midBefore = beforeLines.slice(prefix, m - suffix);
  const midAfter = afterLines.slice(prefix, n - suffix);

  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index += 1) {
    ops.push({ kind: "equal", line: beforeLines[index] });
  }

  if (midBefore.length === 0) {
    for (const line of midAfter) {
      ops.push({ kind: "insert", line });
    }
  } else if (midAfter.length === 0) {
    for (const line of midBefore) {
      ops.push({ kind: "delete", line });
    }
  } else if (midBefore.length + midAfter.length > MAX_DIFF_LINES) {
    for (const line of midBefore) {
      ops.push({ kind: "delete", line });
    }
    for (const line of midAfter) {
      ops.push({ kind: "insert", line });
    }
  } else {
    const rows = midBefore.length;
    const cols = midAfter.length;
    const width = cols + 1;
    const table = new Int32Array((rows + 1) * width);

    for (let row = rows - 1; row >= 0; row -= 1) {
      const rowOffset = row * width;
      const nextRowOffset = (row + 1) * width;
      for (let col = cols - 1; col >= 0; col -= 1) {
        if (midBefore[row] === midAfter[col]) {
          table[rowOffset + col] = table[nextRowOffset + col + 1] + 1;
        } else {
          const down = table[nextRowOffset + col];
          const right = table[rowOffset + col + 1];
          table[rowOffset + col] = Math.max(down, right);
        }
      }
    }

    let row = 0;
    let col = 0;
    while (row < rows && col < cols) {
      if (midBefore[row] === midAfter[col]) {
        ops.push({ kind: "equal", line: midBefore[row] });
        row += 1;
        col += 1;
      } else if (table[(row + 1) * width + col] >= table[row * width + col + 1]) {
        ops.push({ kind: "delete", line: midBefore[row] });
        row += 1;
      } else {
        ops.push({ kind: "insert", line: midAfter[col] });
        col += 1;
      }
    }
    while (row < rows) {
      ops.push({ kind: "delete", line: midBefore[row] });
      row += 1;
    }
    while (col < cols) {
      ops.push({ kind: "insert", line: midAfter[col] });
      col += 1;
    }
  }

  for (let index = m - suffix; index < m; index += 1) {
    ops.push({ kind: "equal", line: beforeLines[index] });
  }

  return ops;
}

export function formatUnifiedDiff(relPath: string, before: string, after: string): string {
  if (before === after) {
    return "";
  }
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const ops = computeLineDiff(beforeLines, afterLines);

  const changeIndices: number[] = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].kind !== "equal") {
      changeIndices.push(index);
    }
  }
  if (changeIndices.length === 0) {
    return "";
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const changeIndex of changeIndices) {
    const start = Math.max(0, changeIndex - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, changeIndex + CONTEXT_LINES);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const normalizedPath = toPosixPath(relPath);
  const output: string[] = [`--- a/${normalizedPath}`, `+++ b/${normalizedPath}`];

  for (const hunk of hunks) {
    let oldLine = 1;
    let newLine = 1;
    for (let index = 0; index < hunk.start; index += 1) {
      const kind = ops[index].kind;
      if (kind !== "insert") {
        oldLine += 1;
      }
      if (kind !== "delete") {
        newLine += 1;
      }
    }

    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let index = hunk.start; index <= hunk.end; index += 1) {
      const op = ops[index];
      if (op.kind === "equal") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.kind === "delete") {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }

    const oldStart = oldCount === 0 ? Math.max(0, oldLine - 1) : oldLine;
    const newStart = newCount === 0 ? Math.max(0, newLine - 1) : newLine;
    output.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    output.push(...body);
  }

  return output.join("\n");
}

function scanExistingFiles(rootDir: string, cache: SnapshotMap): SnapshotMap {
  const next: SnapshotMap = new Map();
  const stack: string[] = [rootDir];

  while (stack.length > 0 && next.size < MAX_TRACKED_FILES) {
    const dir = stack.pop();
    if (!dir) {
      continue;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (next.size >= MAX_TRACKED_FILES) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      let stat: BigIntStats;
      try {
        stat = statSync(fullPath, { bigint: true });
      } catch {
        continue;
      }
      const relPath = toPosixPath(relative(rootDir, fullPath));
      const cached = cache.get(relPath);
      if (cached && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size) {
        next.set(relPath, cached);
      } else {
        next.set(relPath, {
          mtimeNs: stat.mtimeNs,
          size: stat.size,
          content: readTextContent(fullPath, stat.size),
        });
      }
    }
  }

  return next;
}

export interface FileChangeTracker {
  captureBefore: (toolCallId: string, cwd: string) => void;
  diffAfter: (toolCallId: string, cwd: string) => string | undefined;
  reset: () => void;
}

export function createFileChangeTracker(): FileChangeTracker {
  let cachedRoot: string | undefined;
  let cache: SnapshotMap = new Map();
  const pending = new Map<string, { cwd: string; snapshot: SnapshotMap }>();

  return {
    captureBefore(toolCallId: string, cwd: string): void {
      if (cachedRoot !== cwd) {
        cachedRoot = cwd;
        cache = new Map();
      }
      cache = scanExistingFiles(cwd, cache);
      pending.set(toolCallId, { cwd, snapshot: new Map(cache) });
    },

    diffAfter(toolCallId: string, cwd: string): string | undefined {
      const entry = pending.get(toolCallId);
      pending.delete(toolCallId);
      if (!entry || entry.cwd !== cwd) {
        return undefined;
      }

      const diffs: string[] = [];
      const sortedPaths = [...entry.snapshot.keys()].sort();
      for (const relPath of sortedPaths) {
        const before = entry.snapshot.get(relPath);
        if (!before) {
          continue;
        }
        const fullPath = join(cwd, relPath);
        let stat: BigIntStats;
        try {
          stat = statSync(fullPath, { bigint: true });
        } catch {
          cache.delete(relPath);
          continue;
        }
        if (stat.mtimeNs === before.mtimeNs && stat.size === before.size) {
          continue;
        }
        const afterContent = readTextContent(fullPath, stat.size);
        cache.set(relPath, {
          mtimeNs: stat.mtimeNs,
          size: stat.size,
          content: afterContent,
        });
        if (before.content === null || afterContent === null || before.content === afterContent) {
          continue;
        }
        const diff = formatUnifiedDiff(relPath, before.content, afterContent);
        if (diff.length > 0) {
          diffs.push(diff);
        }
      }

      if (diffs.length === 0) {
        return undefined;
      }

      const combined = `[file changes]\n${diffs.join("\n\n")}`;
      if (combined.length > MAX_DIFF_CHARS) {
        return `${combined.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated)`;
      }
      return combined;
    },

    reset(): void {
      cachedRoot = undefined;
      cache = new Map();
      pending.clear();
    },
  };
}
