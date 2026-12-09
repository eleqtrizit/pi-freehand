import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFreehandEnabled } from "./enablement.ts";

/**
 * The per-run meter, Freehand-style: after each settled run, the model sees
 * its own context size, the last request's token split with the cached share,
 * an estimated cost for the session so far, and the elapsed time.
 *
 * The meter is queued with deliverAs "nextTurn" so it enters the model's next
 * request without triggering a response (the model must not answer the meter).
 * Cost accumulates in memory from each turn's reported usage at the current
 * model's rates; it is an estimate, and resets when the process restarts.
 */

/** Custom message type pi-freehand uses for the queued meter. */
const METER_CUSTOM_TYPE = "pi-freehand-meter";

export interface MeterFacts {
  contextTokens: number | null;
  contextWindow: number;
  lastUsage: Usage | null;
  estimatedCostUsd: number;
  elapsedMs: number;
}

/** USD cost of one usage record at per-million-token rates. */
export function estimateCostUsd(
  usage: Usage,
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

function formatElapsed(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return minutes > 0 ? `${minutes}m ${rem}s` : `${rem}s`;
}

/** Pure builder: the meter text the model reads. */
export function buildMeterText(facts: MeterFacts): string {
  const context =
    facts.contextTokens != null && facts.contextWindow > 0
      ? `${facts.contextTokens.toLocaleString("en-US")} / ${facts.contextWindow.toLocaleString("en-US")} tokens (${Math.round(
          (facts.contextTokens / facts.contextWindow) * 100,
        )}% of window)`
      : facts.contextTokens != null
        ? `${facts.contextTokens.toLocaleString("en-US")} tokens (window size unknown)`
        : `unknown (right after compaction); window is ${facts.contextWindow.toLocaleString("en-US")} tokens`;
  const usage = facts.lastUsage
    ? ` Last request: ${facts.lastUsage.input.toLocaleString("en-US")} input` +
      ` (${facts.lastUsage.cacheRead.toLocaleString("en-US")} served from cache), ` +
      `${facts.lastUsage.output.toLocaleString("en-US")} output.`
    : "";
  return (
    `[meter] Context: ${context}.${usage} ` +
    `Estimated cost so far: $${facts.estimatedCostUsd.toFixed(2)}. ` +
    `Elapsed: ${formatElapsed(facts.elapsedMs)}.`
  );
}

export function registerMeter(pi: ExtensionAPI, isEnabled: () => boolean = isFreehandEnabled): void {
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
    const usage = message.usage;
    const rates = ctx.model?.cost;
    lastUsage = usage ?? lastUsage;
    if (usage && rates) {
      estimatedCostUsd += estimateCostUsd(usage, rates);
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!isEnabled()) {
      return;
    }
    const usage = ctx.getContextUsage();
    pi.sendMessage(
      {
        customType: METER_CUSTOM_TYPE,
        content: buildMeterText({
          contextTokens: usage?.tokens ?? null,
          contextWindow: usage?.contextWindow ?? 0,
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
