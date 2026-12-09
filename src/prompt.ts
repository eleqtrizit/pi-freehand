/**
 * pi-freehand's prompt guidance: replaces pi's built-in guideline bullets in
 * the system prompt <rules> section on every run. The rest of pi's prompt
 * stays: preamble, tool list, docs, project context (AGENTS.md), and skills.
 *
 * The guidance states the tool reality: one shell tool for the platform, file
 * work through shell commands, the compact tool with model-authored
 * summarizer instructions, the per-result status line, the per-run meter, and
 * the overflow behavior.
 */

/** Template pieces filled in with runtime facts at each run. */
export interface RuntimeFacts {
  /** ISO date of the run, shown so the model knows "today". */
  date: string;
  /** Host platform, for example "darwin" or "win32". */
  platform: string;
  /** Name of the shell tool on this platform: "bash" or "PowerShell". */
  shellName: string;
}

/**
 * Builds the guideline bullets that replace pi's defaults in <rules>.
 * Written as facts and abilities, not workflow prescriptions. `cliGuidelines`
 * carries the auto-detected CLI bullets (rg over grep, and so on).
 */
export function buildPromptGuidelines(facts: RuntimeFacts, cliGuidelines: string[] = []): string[] {
  return [
    `Today is ${facts.date} (platform: ${facts.platform})`,
    `${facts.shellName} is your one shell tool. Use shell commands for all file work: reading, editing, listing, and searching (for example cat, sed, ls, rg)`,
    ...cliGuidelines,
    `Every ${facts.shellName} result ends with a "[command took Ns; context N% of window]" line`,
    "Set the timeout in seconds on shell calls that might run long; detached jobs run via nohup into a log file",
    "Tools from MCP servers and other extensions (for example web search) are active as declared and are not managed by pi-freehand",
    "The compact tool condenses earlier history into a summary and keeps recent messages; you write the summarizer instructions yourself in a separate call, and they are used once and never stored",
    "If the context ever exceeds the window, the runtime compacts from the last point that fit and the interrupted work resumes there",
    "After each turn you receive a [meter] line with context size, cached share, estimated cost, and elapsed time",
    "Manage your own context: call compact when you judge the history heavier than the work in front of you needs",
  ];
}
