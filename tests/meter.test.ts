import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { buildMeterText, estimateCostUsd, registerMeter } from "../src/meter.ts";

const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

describe("estimateCostUsd", () => {
  it("prices every usage bucket at per-million rates", () => {
    const cost = estimateCostUsd(
      { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
      RATES,
    );
    expect(cost).toBeCloseTo(3 + 15 + 0.3 + 3.75, 6);
  });

  it("a typical request costs fractions of a cent", () => {
    const cost = estimateCostUsd({ input: 80_000, output: 1_000, cacheRead: 75_000, cacheWrite: 5_000 }, RATES);
    expect(cost).toBeGreaterThan(0);
    expect(cost).toBeLessThan(0.5);
  });
});

describe("buildMeterText", () => {
  it("reports context, cached share, cost, and elapsed time", () => {
    const text = buildMeterText({
      contextTokens: 84_132,
      contextWindow: 200_000,
      lastUsage: { input: 79_400, output: 1_102, cacheRead: 75_900, cacheWrite: 3_500 },
      estimatedCostUsd: 0.423,
      elapsedMs: 750_000,
    });
    expect(text).toContain("84,132 / 200,000 tokens (42% of window)");
    expect(text).toContain("79,400 input (75,900 served from cache), 1,102 output");
    expect(text).toContain("$0.42");
    expect(text).toContain("12m 30s");
  });

  it("handles unknown context size right after compaction", () => {
    const text = buildMeterText({
      contextTokens: null,
      contextWindow: 200_000,
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: 5_000,
    });
    expect(text).toContain("unknown");
    expect(text).toContain("5s");
  });

  it("emits no NaN or Infinity when the window size is zero", () => {
    const text = buildMeterText({
      contextTokens: 1_000,
      contextWindow: 0,
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: 0,
    });
    expect(text).toContain("1,000 tokens");
    expect(text).not.toMatch(/NaN|Infinity/);
  });
});

function fakePi() {
  const handlers: Record<string, (event?: unknown, ctx?: unknown) => unknown> = {};
  const sendMessage = vi.fn();
  const api = {
    on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
      handlers[event] = handler;
    },
    sendMessage,
  } as unknown as ExtensionAPI;
  return { api, handlers, sendMessage };
}

function assistantTurn(usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) {
  return {
    message: { role: "assistant", usage },
  };
}

describe("registerMeter", () => {
  it("accumulates cost across assistant turns and queues one meter per settled run", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    const turnCtx = { model: { cost: RATES } };

    await pi.handlers.turn_end(assistantTurn({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }), turnCtx);
    await pi.handlers.turn_end(assistantTurn({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }), turnCtx);
    // Non-assistant turns (tool results land separately) do not affect the meter.
    await pi.handlers.turn_end({ message: { role: "toolResult" } }, turnCtx);
    await pi.handlers.agent_settled(
      {},
      {
        getContextUsage: () => ({ tokens: 1_000, contextWindow: 2_000, percent: 50 }),
      },
    );

    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = pi.sendMessage.mock.calls[0];
    // 2 requests: 10*3 + 5*15 = 105 per request, 210 total, per-million rates => tiny.
    expect(message.content).toContain("1,000 / 2,000 tokens (50% of window)");
    expect(message.content).toContain("$0.00");
    expect(message.customType).toBe("pi-freehand-meter");
    expect(options).toEqual({ deliverAs: "nextTurn" });
  });

  it("skips cost accumulation when the model lacks rate data", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    await pi.handlers.turn_end(assistantTurn({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }), {
      model: undefined,
    });
    await pi.handlers.agent_settled(
      {},
      {
        getContextUsage: () => ({ tokens: 100, contextWindow: 200, percent: 50 }),
      },
    );
    const [message] = pi.sendMessage.mock.calls[0];
    expect(message.content).toContain("$0.00");
  });

  it("resets on session start", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    const turnCtx = { model: { cost: RATES } };
    await pi.handlers.turn_end(assistantTurn({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }), turnCtx);
    await pi.handlers.session_start({}, {});
    await pi.handlers.agent_settled(
      {},
      {
        getContextUsage: () => ({ tokens: 100, contextWindow: 200, percent: 50 }),
      },
    );
    const [message] = pi.sendMessage.mock.calls[0];
    expect(message.content).toContain("$0.00");
  });

  it("sends no meter while pi-freehand is disabled", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => false);
    const turnCtx = { model: { cost: RATES } };
    await pi.handlers.turn_end(assistantTurn({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }), turnCtx);
    await pi.handlers.agent_settled(
      {},
      {
        getContextUsage: () => ({ tokens: 100, contextWindow: 200, percent: 50 }),
      },
    );
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });
});
