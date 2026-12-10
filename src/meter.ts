import type { Usage } from "@earendil-works/pi-ai";
import type { ContextUsage, ExtensionAPI } from "@earendil-works/pi-coding-agent";

const METER_CUSTOM_TYPE = "pi-freehand-meter";

export interface MeterFacts {
  contextUsage: ContextUsage | undefined;
  lastUsage: Usage | null;
  estimatedCostUsd: number;
  elapsedMs: number;
}

export function estimateCostUsd(
  usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">,
  rates: { input: number; output: number; cacheRead: number; cacheWrite: number },
): number {
  return (
    (usage.input * rates.input +
      usage.output * rates.output +
      usage.cacheRead * rates.cacheRead +
      usage.cacheWrite * rates.cacheWrite) /
    1_000_000
  );
}

function turnCostUsd(
  usage: Usage,
  rates: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined,
): number {
  const reportedTotal = usage.cost?.total;
  if (
    typeof reportedTotal === "number" &&
    Number.isFinite(reportedTotal) &&
    (reportedTotal > 0 || usage.cost?.totalFromProvider === true)
  ) {
    return reportedTotal;
  }
  return rates ? estimateCostUsd(usage, rates) : 0;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return minutes > 0 ? `${minutes}m ${rem}s` : `${rem}s`;
}

function formatContext(contextUsage: ContextUsage | undefined): string {
  if (contextUsage === undefined) {
    return "window unknown";
  }
  const { tokens, contextWindow } = contextUsage;
  if (tokens != null && contextWindow > 0) {
    return `${tokens.toLocaleString("en-US")} / ${contextWindow.toLocaleString("en-US")} tokens (${Math.round(
      (tokens / contextWindow) * 100,
    )}% of window)`;
  }
  if (tokens != null) {
    return `${tokens.toLocaleString("en-US")} tokens (window size unknown)`;
  }
  return contextWindow > 0
    ? `unknown (right after compaction); window is ${contextWindow.toLocaleString("en-US")} tokens`
    : "window unknown";
}

function formatLastUsage(lastUsage: Usage | null): string {
  if (!lastUsage) {
    return "";
  }
  const totalInput = lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite;
  const cacheDetails =
    lastUsage.cacheWrite > 0
      ? `${lastUsage.cacheRead.toLocaleString("en-US")} served from cache, ${lastUsage.cacheWrite.toLocaleString("en-US")} cache write`
      : `${lastUsage.cacheRead.toLocaleString("en-US")} served from cache`;
  return (
    ` Last request: ${totalInput.toLocaleString("en-US")} input (${cacheDetails}), ` +
    `${lastUsage.output.toLocaleString("en-US")} output.`
  );
}

export function buildMeterText(facts: MeterFacts): string {
  return (
    `[meter] Context: ${formatContext(facts.contextUsage)}.${formatLastUsage(facts.lastUsage)} ` +
    `Estimated cost so far: $${facts.estimatedCostUsd.toFixed(2)}. ` +
    `Elapsed: ${formatElapsed(facts.elapsedMs)}.`
  );
}

export function registerMeter(
  pi: ExtensionAPI,
  isEnabled: () => boolean,
  shouldSkip: () => boolean = () => false,
): void {
  let startedAt = Date.now();
  let estimatedCostUsd = 0;
  let lastUsage: Usage | null = null;

  pi.on("session_start", () => {
    startedAt = Date.now();
    estimatedCostUsd = 0;
    lastUsage = null;
  });

  pi.on("turn_end", (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant") {
      return;
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      return;
    }
    const usage = message.usage;
    if (!usage) {
      return;
    }
    lastUsage = usage;
    estimatedCostUsd += turnCostUsd(usage, ctx.model?.cost);
  });

  pi.on("session_compact", (event, ctx) => {
    const usage = event.compactionEntry.usage;
    if (!usage) {
      return;
    }
    estimatedCostUsd += turnCostUsd(usage, ctx.model?.cost);
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!isEnabled() || event.aborted || shouldSkip()) {
      return;
    }
    pi.sendMessage(
      {
        customType: METER_CUSTOM_TYPE,
        content: buildMeterText({
          contextUsage: ctx.getContextUsage(),
          lastUsage,
          estimatedCostUsd,
          elapsedMs: Date.now() - startedAt,
        }),
        display: true,
      },
      { deliverAs: "nextTurn" },
    );
  });
}
