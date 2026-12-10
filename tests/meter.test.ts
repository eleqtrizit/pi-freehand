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

  it("emits no NaN or Infinity when the window size is zero or values are non-finite", () => {
    const zeroWindow = buildMeterText({
      contextUsage: { tokens: 1_000, contextWindow: 0, percent: null },
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: 0,
    });
    expect(zeroWindow).toContain("1,000 tokens (window size unknown)");
    expect(zeroWindow).not.toMatch(/NaN|Infinity/);

    const nonFinite = buildMeterText({
      contextUsage: { tokens: Number.NaN, contextWindow: Number.POSITIVE_INFINITY, percent: Number.NaN },
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: Number.NaN,
    });
    expect(nonFinite).toContain("Context: window unknown.");
    expect(nonFinite).toContain("Elapsed: 0s.");
    expect(nonFinite).not.toMatch(/NaN|Infinity/);

    const negativeAndMinute = buildMeterText({
      contextUsage: { tokens: null, contextWindow: 0, percent: null },
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: -5_000,
    });
    expect(negativeAndMinute).toContain("Context: window unknown.");
    expect(negativeAndMinute).toContain("Elapsed: 0s.");

    const exactMinute = buildMeterText({
      contextUsage: undefined,
      lastUsage: null,
      estimatedCostUsd: 0,
      elapsedMs: 60_000,
    });
    expect(exactMinute).toContain("Elapsed: 1m 0s.");
  });
});

type EventHandler = (event?: unknown, ctx?: unknown) => unknown;

function fakePi() {
  const handlers: Record<string, EventHandler[]> = {};
  const api = {
    on: (event: string, handler: EventHandler) => {
      handlers[event] ??= [];
      handlers[event].push(handler);
    },
  } as unknown as ExtensionAPI;

  async function emit(event: string, payload: unknown = {}, ctx: unknown = {}): Promise<unknown> {
    let lastResult: unknown;
    for (const handler of handlers[event] ?? []) {
      const result = await handler(payload, ctx);
      if (result !== undefined) {
        lastResult = result;
      }
    }
    return lastResult;
  }

  return { api, emit };
}

function assistantTurn(usage: Usage | undefined, stopReason: "stop" | "error" | "aborted" = "stop") {
  return {
    message: { role: "assistant", usage, stopReason },
  };
}

function nextTurnCtx(usage: ContextUsage | undefined) {
  return { getContextUsage: () => usage };
}

interface BeforeAgentStartResult {
  message?: {
    customType: string;
    content: string;
    display: boolean;
  };
}

describe("registerMeter", () => {
  it("accumulates non-zero cost across assistant turns, delivers lazily via before_agent_start, and ignores non-assistant turns", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
      const pi = fakePi();
      registerMeter(pi.api, () => true);
      const turnCtx = { model: { cost: RATES } };

      await pi.emit("agent_start", {}, {});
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
      await pi.emit("turn_end", assistantTurn(undefined), turnCtx);
      await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});

      vi.advanceTimersByTime(65_000);
      const result = (await pi.emit(
        "before_agent_start",
        {},
        nextTurnCtx({ tokens: 1_000, contextWindow: 2_000, percent: 50 }),
      )) as BeforeAgentStartResult | undefined;

      expect(result?.message?.customType).toBe("pi-freehand-meter");
      expect(result?.message?.display).toBe(true);
      expect(result?.message?.content).toContain("1,000 / 2,000 tokens (50% of window)");
      expect(result?.message?.content).toContain("1,000,000 input (0 served from cache), 100,000 output");
      expect(result?.message?.content).toContain("$9.00");
      expect(result?.message?.content).toContain("Elapsed: 1m 5s.");

      const secondStart = await pi.emit(
        "before_agent_start",
        {},
        nextTurnCtx({ tokens: 1_000, contextWindow: 2_000, percent: 50 }),
      );
      expect(secondStart).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("suppresses the meter when a run ends on an error or aborted assistant turn", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    const turnCtx = { model: { cost: RATES } };

    await pi.emit("agent_start", {}, {});
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }), "error"),
      turnCtx,
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
    expect(
      await pi.emit("before_agent_start", {}, nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 })),
    ).toBeUndefined();

    await pi.emit("agent_start", {}, {});
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }), "aborted"),
      turnCtx,
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
    expect(
      await pi.emit("before_agent_start", {}, nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 })),
    ).toBeUndefined();

    await pi.emit("agent_start", {}, {});
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 }), "stop"),
      turnCtx,
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
    const recovered = (await pi.emit(
      "before_agent_start",
      {},
      nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 }),
    )) as BeforeAgentStartResult | undefined;
    expect(recovered?.message?.content).toContain("$4.50");
  });

  it("accumulates compaction LLM costs from session_compact without overwriting lastUsage and clears pending pre-compaction meters", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    const turnCtx = { model: { cost: RATES } };

    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 }, 1.25)),
      turnCtx,
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});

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
    expect(
      await pi.emit("before_agent_start", {}, nextTurnCtx({ tokens: null, contextWindow: 200_000, percent: null })),
    ).toBeUndefined();

    await pi.emit("session_compact", { type: "session_compact", compactionEntry: {} }, turnCtx);
    await pi.emit(
      "session_compact",
      {
        type: "session_compact",
        compactionEntry: {
          usage: makeUsage({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, 0),
        },
      },
      turnCtx,
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});

    const afterAutoCompact = (await pi.emit(
      "before_agent_start",
      {},
      nextTurnCtx({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
    )) as BeforeAgentStartResult | undefined;
    expect(afterAutoCompact?.message?.content).toContain("$6.75");
    expect(afterAutoCompact?.message?.content).toContain("100,000 input (0 served from cache), 10,000 output");
  });

  it("clears pending meter and stale lastUsage on session_tree while adding branch summary usage", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    const turnCtx = { model: { cost: RATES } };

    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 }, 1.0)),
      turnCtx,
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});

    await pi.emit(
      "session_tree",
      {
        type: "session_tree",
        newLeafId: "leaf-a",
        oldLeafId: "leaf-b",
        summaryEntry: {
          usage: makeUsage({ input: 50_000, output: 5_000, cacheRead: 0, cacheWrite: 0 }, 0.5),
        },
      },
      turnCtx,
    );

    expect(
      await pi.emit("before_agent_start", {}, nextTurnCtx({ tokens: 10_000, contextWindow: 200_000, percent: 5 })),
    ).toBeUndefined();

    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
    const afterTree = (await pi.emit(
      "before_agent_start",
      {},
      nextTurnCtx({ tokens: 10_000, contextWindow: 200_000, percent: 5 }),
    )) as BeforeAgentStartResult | undefined;
    expect(afterTree?.message?.content).toContain("$1.50");
    expect(afterTree?.message?.content).not.toContain("Last request:");
  });

  it("prefers provider/pi-ai calculated usage.cost.total, honors provider-billed $0.00, and rejects negative or non-finite costs", async () => {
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
      "turn_end",
      assistantTurn(makeUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, -1.5, true)),
      { model: undefined },
    );
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: Number.NaN, output: 0, cacheRead: 0, cacheWrite: 0 }, Number.NaN)),
      { model: { cost: RATES } },
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
    const result = (await pi.emit(
      "before_agent_start",
      {},
      nextTurnCtx({ tokens: 500, contextWindow: 1_000, percent: 50 }),
    )) as BeforeAgentStartResult | undefined;
    expect(result?.message?.content).toContain("$3.45");
  });

  it("skips cost accumulation when both usage.cost.total and model rates are absent", async () => {
    const pi = fakePi();
    registerMeter(pi.api, () => true);
    await pi.emit(
      "turn_end",
      assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 })),
      { model: undefined },
    );
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
    const result = (await pi.emit("before_agent_start", {}, nextTurnCtx(undefined))) as
      | BeforeAgentStartResult
      | undefined;
    expect(result?.message?.content).toContain("Context: window unknown.");
    expect(result?.message?.content).toContain("$0.00");
  });

  it("resets accumulated cost, elapsed time, pending state, and last usage on session_start", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
      const pi = fakePi();
      registerMeter(pi.api, () => true);
      const turnCtx = { model: { cost: RATES } };

      await pi.emit(
        "turn_end",
        assistantTurn(makeUsage({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 })),
        turnCtx,
      );
      await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
      vi.advanceTimersByTime(90_000);

      await pi.emit("session_start", { type: "session_start", reason: "new" }, {});
      expect(
        await pi.emit("before_agent_start", {}, nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 })),
      ).toBeUndefined();

      vi.advanceTimersByTime(4_000);
      await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
      const result = (await pi.emit(
        "before_agent_start",
        {},
        nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 }),
      )) as BeforeAgentStartResult | undefined;
      expect(result?.message?.content).toContain("$0.00");
      expect(result?.message?.content).toContain("Elapsed: 4s.");
      expect(result?.message?.content).not.toContain("Last request:");
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops pending meters when disabled before next turn and sends none while disabled or aborted", async () => {
    let enabled = true;
    const togglePi = fakePi();
    registerMeter(togglePi.api, () => enabled);
    await togglePi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
    enabled = false;
    expect(
      await togglePi.emit("before_agent_start", {}, nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 })),
    ).toBeUndefined();
    enabled = true;
    expect(
      await togglePi.emit("before_agent_start", {}, nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 })),
    ).toBeUndefined();

    const disabledPi = fakePi();
    registerMeter(disabledPi.api, () => false);
    await disabledPi.emit("agent_settled", { type: "agent_settled", aborted: false }, {});
    expect(
      await disabledPi.emit("before_agent_start", {}, nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 })),
    ).toBeUndefined();

    const abortedPi = fakePi();
    registerMeter(abortedPi.api, () => true);
    await abortedPi.emit("agent_settled", { type: "agent_settled", aborted: true }, {});
    expect(
      await abortedPi.emit("before_agent_start", {}, nextTurnCtx({ tokens: 100, contextWindow: 200, percent: 50 })),
    ).toBeUndefined();
  });
});
