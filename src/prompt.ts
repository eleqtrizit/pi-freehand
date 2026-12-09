export interface RuntimeFacts {
  date: string;
  platform: string;
  shellName: string;
}

export function buildPromptGuidelines(facts: RuntimeFacts, cliGuidelines: string[] = []): string[] {
  const isPowerShell = facts.shellName === "PowerShell";
  const fileExamples = isPowerShell ? "Get-Content, Set-Content, Get-ChildItem, rg" : "cat, sed, ls, rg";
  const detachHint = isPowerShell ? "Start-Process or Start-Job redirected to a log file" : "nohup into a log file";

  return [
    `Today is ${facts.date} (platform: ${facts.platform})`,
    `${facts.shellName} is your one shell tool. Use shell commands for all file work: reading, editing, listing, and searching (for example ${fileExamples})`,
    ...cliGuidelines,
    `Every ${facts.shellName} result includes a "[command took Ns; context N% of window]" status line`,
    `Set the timeout in seconds on shell calls that might run long; detached jobs run via ${detachHint}`,
    "Tools from MCP servers and other extensions (for example web search) are active as declared and are not managed by pi-freehand",
    "The compact tool condenses earlier history into a summary and keeps recent messages; you write the summarizer instructions yourself in a separate call, and they are used once and never stored",
    "If the context ever exceeds the window, the runtime compacts from the last point that fit and the interrupted work resumes there",
    "After each run you receive a [meter] line with context size, cached share, estimated cost, and elapsed time",
    "Manage your own context: call compact when you judge the history heavier than the work in front of you needs",
  ];
}
