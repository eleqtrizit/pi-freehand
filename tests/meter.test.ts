import type { Usage } from "@earendil-works/pi-ai";
import type { ContextUsage, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { buildMeterText, estimateCostUsd, registerMeter } from "../src/meter.ts";

const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

function makeUsage(
  counts: { input: number; output: number; cacheRead: number; cacheWrite: number },
  costTotal = 0,
  totalFromProvider = false,
): Usage {
  return {
    ...counts,
    totalTokens: counts.input + counts.output + counts.cacheRead + counts.cacheWrite,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: costTotal,
      totalFromProvider,
    },
  };
}

describe("estimateCostUsd", () => {
  it("prices every usage bucket at per-million rates", () => {
    const cost = estimateCostUsd(
      { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
      RATES,
    );
    expect(cost).toBeCloseTo(3 + 15 + 0.3 + 3.75, 6);
  });

  it("computes the exact cost for a mixed-cache request", () => {
    const cost = estimateCostUsd({ input: 80_000, output: 1_000, cacheRead: 75_000, cacheWrite: 5_000 }, RATES);
    expect(cost).toBeCloseTo(0.29625, 6);
  });
});

describe("buildMeterText", () => {
  it("reports context, total input with cached and cache-write split, cost, and elapsed time", () => {
    const text = buildMeterText({
      contextUsage: { tokens: 84_132, contextWindow: 200_000, percent: 42.066 },
      lastUsage: makeUsage({ input: 200, output: 1_102, cacheRead: 75_900, cacheWrite: 3_500 }),
      estimatedCostUsd: 0.423,
      elapsedMs: 750_000,
    });
    expect(text).toContain("84,132 / 200,000 tokens (42% of window)");
    expect(text).toContain("79,600 input (75,900 served from cache, 3,500 cache write), 1,102 output");
    expect(text).toContain("$0.42");
    expect(text).toContain("12m 30s");
  });

  it("handles unknown context size right after compaction", () => {
    const text = buildMeterText({
      contextUsage: { tokens: null, contextWindow: 200_000, percent: null },
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: 5_000,
    });
    expect(text).toContain("unknown (right after compaction); window is 200,000 tokens");
    expect(text).toContain("5s");
  });

  it("distinguishes missing context usage from post-compaction state", () => {
    const text = buildMeterText({
      contextUsage: undefined,
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: 0,
    });
    expect(text).toContain("Context: window unknown.");
    expect(text).not.toContain("right after compaction");
  });

  it("emits no NaN or Infinity when the window size is zero", () => {
    const text = buildMeterText({
      contextUsage: { tokens: 1_000, contextWindow: 0, percent: null },
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: 0,
    });
    expect(text).toContain("1,000 tokens (window size unknown)");
    expect(text).not.toMatch(/NaN|Infinity/);
  });
});

type EventHandler = (event?: unknown, ctx?: unknown) => unknown;

function fakePi() {
  const handlers: Record<string, EventHandler[]> = {};
  const sendMessage = vi.fn();
  const api = {
    on: (event: string, handler: EventHandler) => {
      handlers[event] ??= [];
      handlers[event].push(handler);
    },
    sendMessage,
  } as unknown as ExtensionAPI;

  async function emit(event: string, payload: unknown = {}, ctx: unknown = {}): Promise<void> {
    for (const handler of handlers[event] ?? []) {
      await handler(payload, ctx);
    }
  }

  return { api, emit, sendMessage };
}

function assistantTurn(usage: Usage, stopReason: "stop" | "error" | "aborted" = "stop") {
  return {
    message: { role: "assistant", usage, stopReason },
  };
}

function settledCtx(usage: ContextUsage | undefined) {
  return { getContextUsage: () => usage };
}

describe("registerMeter", () => {
  it("accumulates non-zero cost across assistant turns and ignores non-assistant, error, or aborted turns", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    const turnCtx = { model: { cost: RATES } };

    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 })),
      turnCtx,
    );
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 })),
      turnCtx,
    );
    await pi.emit("turn_end", { message: { role: "toolResult" } }, turnCtx);
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }), "error"),
      turnCtx,
    );
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }), "aborted"),
      turnCtx,
    );
    await pi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      settledCtx({ tokens: 1_000, contextWindow: 2_000, percent: 50 }),
    );

    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = pi.sendMessage.mock.calls[0];
    expect(message.content).toContain("1,000 / 2,000 tokens (50% of window)");
    expect(message.content).toContain("1,000,000 input (0 served from cache), 100,000 output");
    expect(message.content).toContain("$9.00");
    expect(message.customType).toBe("pi-freehand-meter");
    expect(options).toEqual({ deliverAs: "nextTurn" });
  });

  it("accumulates compaction LLM costs from session_compact without overwriting lastUsage", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    const turnCtx = { model: { cost: RATES } };

    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 }, 1.25)),
      turnCtx,
    );
    await pi.emit(
      "session_compact",
      {
        type: "session_compact",
        compactionEntry: {
          usage: makeUsage({ input: 500_000, output: 50_000, cacheRead: 0, cacheWrite: 0 }, 2.5),
        },
      },
      turnCtx,
    );
    await pi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      settledCtx({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
    );

    const [message] = pi.sendMessage.mock.calls[0];
    expect(message.content).toContain("$3.75");
    expect(message.content).toContain("100,000 input (0 served from cache), 10,000 output");
  });

  it("prefers provider/pi-ai calculated usage.cost.total and honors provider-billed $0.00", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 500_000, output: 10_000, cacheRead: 0, cacheWrite: 0 }, 3.45)),
      { model: undefined },
    );
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }, 0, true)),
      { model: { cost: RATES } },
    );
    await pi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      settledCtx({ tokens: 500, contextWindow: 1_000, percent: 50 }),
    );
    const [message] = pi.sendMessage.mock.calls[0];
    expect(message.content).toContain("$3.45");
  });

  it("skips cost accumulation when both usage.cost.total and model rates are absent", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 })),
      { model: undefined },
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, settledCtx(undefined));
    const [message] = pi.sendMessage.mock.calls[0];
    expect(message.content).toContain("Context: window unknown.");
    expect(message.content).toContain("$0.00");
  });

  it("resets accumulated cost and last usage on session_start", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    const turnCtx = { model: { cost: RATES } };

    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 })),
      turnCtx,
    );
    await pi.emit("session_start", { type: "session_start", reason: "new" }, {});
    await pi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      settledCtx({ tokens: 100, contextWindow: 200, percent: 50 }),
    );
    const [message] = pi.sendMessage.mock.calls[0];
    expect(message.content).toContain("$0.00");
    expect(message.content).not.toContain("Last request:");
  });

  it("sends no meter while disabled, aborted, or when compaction is pending", async () => {
    const disabledPi = fakePi();
    registerMeter(disabledPi.api, () => false);
    await disabledPi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      settledCtx({ tokens: 100, contextWindow: 200, percent: 50 }),
    );
    expect(disabledPi.sendMessage).not.toHaveBeenCalled();

    const abortedPi = fakePi();
    registerMeter(abortedPi.api, () => true);
    await abortedPi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      settledCtx({ tokens: 100, contextWindow: 200, percent: 50 }),
    );
    expect(abortedPi.sendMessage).not.toHaveBeenCalled();

    const compactingPi = fakePi();
    registerMeter(
      compactingPi.api,
      () => true,
      () => true,
    );
    await compactingPi.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      settledCtx({ tokens: 100, contextWindow: 200, percent: 50 }),
    );
    expect(compactingPi.sendMessage).not.toHaveBeenCalled();
  });
});
