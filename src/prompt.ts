export interface RuntimeFacts {
  date: string;
  platform: string;
  shellName: string;
}

interface FileEditingSectionOptions {
  hasReadImageTool?: boolean;
}

export function buildPromptGuidelines(facts: RuntimeFacts, cliGuidelines: string[] = []): string[] {
  const isPowerShell = facts.shellName === "PowerShell";
  const detachHint = isPowerShell ? "Start-Process redirected to a log file" : "nohup into a log file";

  return [
    `Today is ${facts.date} (platform: ${facts.platform})`,
    `${facts.shellName} is your one shell tool. Use shell commands for all file work: reading, editing, listing, and searching (see the file-editing section)`,
    ...cliGuidelines,
    `Every ${facts.shellName} result includes a "[command took Ns; context N% of window]" status line, and appends a "[file changes]" unified diff whenever the command modifies existing files`,
    `Set the timeout in seconds on shell calls that might run long; detached jobs run via ${detachHint}`,
    "Tools from MCP servers and other extensions (for example web search) are active as declared and are not managed by pi-freehand",
    "The compact tool condenses earlier history into a summary and keeps recent messages; you write the summarizer instructions yourself in a separate call, and they are used once and never stored",
    "If the context ever exceeds the window, the runtime compacts from the last point that fit and the interrupted work resumes there",
    "After each run you receive a [meter] line with context size, cached share, estimated cost, and elapsed time",
    "Manage your own context: call compact when you judge the history heavier than the work in front of you needs",
    "When you repeat a non-trivial repo task (checks, codemods, generators, or inspections), build a small reusable script in .tools/ and record its usage in AGENTS.md so future runs can reuse it",
  ];
}

export function buildFileEditingSection(facts: RuntimeFacts, options?: FileEditingSectionOptions): string {
  const isPowerShell = facts.shellName === "PowerShell";
  const readImageRule = options?.hasReadImageTool
    ? " Never call `read-image` on source code or text files; it is for images only."
    : "";

  if (isPowerShell) {
    return [
      "## File Reading and Editing (PowerShell-only mode)",
      "",
      `You do not have dedicated \`read\`, \`write\`, or \`edit\` tools. Use \`PowerShell\` for all text file operations.${readImageRule}`,
      "",
      "### Reading files",
      "- Use `rg -n` (or `Select-String`) to locate symbols and lines before opening a file.",
      "- Inspect specific line ranges with line numbers instead of dumping whole files with `Get-Content` repeatedly (for example `Get-Content -Path <file> | Select-Object -Skip (<start>-1) -First (<end>-<start>+1)`).",
      "",
      "### Editing files",
      "- Strongly prefer targeted edits over rewriting an entire file with `Set-Content`: small edits produce clean, focused diffs that are easy to code review, whereas whole-file rewrites create noisy diffs and risk dropping unrelated code.",
      "- For multi-line or structured edits, pipe a single-quoted here-string (`@' ... '@`) into `python -` so PowerShell never interpolates `$` or backticks.",
      "- Always assert exact match counts before writing: bare `replace()` silently does nothing on a missed match or edits the wrong occurrence on duplicates. The shell tool result automatically appends a `[file changes]` unified diff for modified existing files, so you do not need to print diffs manually:",
      "",
      "```powershell",
      "@'",
      "from pathlib import Path",
      "",
      'p = Path("path/to/file")',
      'old = p.read_text(encoding="utf-8")',
      'target = """exact old block"""',
      'replacement = """exact new block"""',
      "",
      "count = old.count(target)",
      'assert count == 1, f"Expected 1 match, found {count}"',
      "new = old.replace(target, replacement, 1)",
      "",
      'tmp = p.with_suffix(p.suffix + ".tmp")',
      'tmp.write_text(new, encoding="utf-8")',
      "tmp.replace(p)",
      "'@ | python -",
      "```",
      "",
      "- Batch multiple independent edits to the same file into one script (checking `assert count == 1` for each) instead of running separate commands.",
      "- Check surrounding indentation and enclosing scope before inserting new functions or tests.",
      "- Write atomically via a `.tmp` file and `tmp.replace(p)` so a failed script never truncates the target file.",
      "- Do not leave ad-hoc helper scripts in `$env:TEMP`. Run inline here-strings instead.",
    ].join("\n");
  }

  return [
    "## File Reading and Editing (bash-only mode)",
    "",
    `You do not have dedicated \`read\`, \`write\`, or \`edit\` tools. Use \`bash\` for all text file operations.${readImageRule}`,
    "",
    "### Reading files",
    "- Use `rg -n` to locate symbols and lines before opening a file.",
    "- Use `nl -ba <file> | sed -n '<start>,<end>p'` to inspect specific line ranges with line numbers. Avoid dumping whole files with `cat` repeatedly.",
    "",
    "### Editing files",
    "- Strongly prefer targeted edits over rewriting an entire file with `cat > file << 'EOF'`: small edits produce clean, focused diffs that are easy to code review, whereas whole-file rewrites create noisy diffs and risk dropping unrelated code.",
    "- For multi-line or structured edits, use `python3 - <<'PYEOF'` (always single-quote `'PYEOF'` so the shell never interpolates `$` or backticks).",
    "- Always assert exact match counts before writing: bare `replace()` silently does nothing on a missed match or edits the wrong occurrence on duplicates. The shell tool result automatically appends a `[file changes]` unified diff for modified existing files, so you do not need to print diffs manually:",
    "",
    "```bash",
    "python3 - <<'PYEOF'",
    "from pathlib import Path",
    "",
    'p = Path("path/to/file")',
    "old = p.read_text()",
    'target = """exact old block"""',
    'replacement = """exact new block"""',
    "",
    "count = old.count(target)",
    'assert count == 1, f"Expected 1 match, found {count}"',
    "new = old.replace(target, replacement, 1)",
    "",
    'tmp = p.with_suffix(p.suffix + ".tmp")',
    "tmp.write_text(new)",
    "tmp.replace(p)",
    "PYEOF",
    "```",
    "",
    "- Batch multiple independent edits to the same file into one `python3` script (checking `assert count == 1` for each) instead of running separate commands.",
    "- Check surrounding indentation and enclosing scope (`nl -ba | sed -n`) before inserting new functions or tests.",
    "- Write atomically via a `.tmp` file and `tmp.replace(p)` so a failed script never truncates the target file.",
    "- Do not leave ad-hoc helper scripts in `/tmp`. Run inline heredocs instead.",
  ].join("\n");
}
