import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  buildPromptAuthorMessage,
  buildSummarizerMessage,
  type CompactionDeps,
  conversationToSummarize,
  modelAuthoredCompaction,
  PROMPT_AUTHOR_ASK,
} from "../src/compaction.ts";

type PrepMessage = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];

function makeUsage(overrides?: Partial<Usage>): Usage {
  return {
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 150,
    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    ...overrides,
  };
}

function fakeAssistant(
  text: string,
  overrides?: Partial<Pick<AssistantMessage, "stopReason" | "errorMessage" | "content" | "usage">>,
): AssistantMessage {
  return {
    role: "assistant",
    content: overrides?.content ?? [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: overrides?.usage ?? makeUsage(),
    stopReason: overrides?.stopReason ?? "stop",
    errorMessage: overrides?.errorMessage,
    timestamp: Date.now(),
  };
}

function fakeUserMessage(text: string): PrepMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  };
}

function fakeEvent(overrides?: {
  previousSummary?: string;
  customInstructions?: string;
  reason?: SessionBeforeCompactEvent["reason"];
  turnPrefixMessages?: PrepMessage[];
  signal?: AbortSignal;
  fileOps?: SessionBeforeCompactEvent["preparation"]["fileOps"];
}): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    reason: overrides?.reason ?? "manual",
    willRetry: false,
    customInstructions: overrides?.customInstructions,
    signal: overrides?.signal ?? new AbortController().signal,
    branchEntries: [],
    preparation: {
      firstKeptEntryId: "kept-1",
      messagesToSummarize: [fakeUserMessage("fix the login bug"), fakeUserMessage("run the tests")],
      turnPrefixMessages: overrides?.turnPrefixMessages ?? [],
      isSplitTurn: (overrides?.turnPrefixMessages?.length ?? 0) > 0,
      tokensBefore: 12345,
      previousSummary: overrides?.previousSummary,
      fileOps: overrides?.fileOps ?? {
        read: new Set(["src/login.ts", "src/shared.ts"]),
        written: new Set(["src/login.test.ts"]),
        edited: new Set(["src/shared.ts", "src/login.test.ts"]),
      },
      settings: {
        enabled: true,
        reserveTokens: 16384,
        keepRecentTokens: 20000,
      },
    },
  };
}

function capturingDeps(
  authorResponse: AssistantMessage,
  summaryResponse: AssistantMessage,
): CompactionDeps & { authorRequests: string[]; summarizerRequests: string[] } {
  const authorRequests: string[] = [];
  const summarizerRequests: string[] = [];
  return {
    authorRequests,
    summarizerRequests,
    authorPrompt: async (text) => {
      authorRequests.push(text);
      return authorResponse;
    },
    summarize: async (text) => {
      summarizerRequests.push(text);
      return summaryResponse;
    },
  };
}

describe("message builders", () => {
  it("side call A contains the ask, the conversation, previous summary, and optional user focus", () => {
    const message = buildPromptAuthorMessage("[User]: fix the login bug", "old summary text", "preserve SQL queries");
    expect(message).toContain(PROMPT_AUTHOR_ASK);
    expect(message).toContain("<conversation>");
    expect(message).toContain("[User]: fix the login bug");
    expect(message).toContain("<previous-summary>");
    expect(message).toContain("old summary text");
    expect(message).toContain("<user-focus>\npreserve SQL queries\n</user-focus>");
  });

  it("side call A omits user-focus when customInstructions is empty or whitespace", () => {
    expect(buildPromptAuthorMessage("[User]: hi", undefined, "   ")).not.toContain("<user-focus>");
  });

  it("side call B carries the model prompt and previous summary without canned sections", () => {
    const message = buildSummarizerMessage("PRIORITY: keep file paths verbatim", "conversation text", "prior notes");
    expect(message).toContain("<instructions>");
    expect(message).toContain("PRIORITY: keep file paths verbatim");
    expect(message).toContain("<conversation>");
    expect(message).toContain("<previous-summary>\nprior notes\n</previous-summary>");
    expect(message).not.toContain("Goal");
  });

  it("conversationToSummarize serializes messagesToSummarize followed by turnPrefixMessages", () => {
    const text = conversationToSummarize(fakeEvent({ turnPrefixMessages: [fakeUserMessage("split prefix turn")] }));
    const loginIdx = text.indexOf("fix the login bug");
    const testsIdx = text.indexOf("run the tests");
    const prefixIdx = text.indexOf("split prefix turn");
    expect(loginIdx).toBeGreaterThanOrEqual(0);
    expect(testsIdx).toBeGreaterThan(loginIdx);
    expect(prefixIdx).toBeGreaterThan(testsIdx);
  });
});

describe("modelAuthoredCompaction", () => {
  it("runs both side calls, combines usage including optional splits, deduplicates files, and stores only the summary", async () => {
    const authorUsage = makeUsage({
      input: 1000,
      output: 200,
      cacheWrite: 100,
      cacheWrite1h: 50,
      reasoning: 40,
      totalTokens: 1300,
      cost: {
        input: 0.01,
        output: 0.02,
        cacheRead: 0,
        cacheWrite: 0.001,
        total: 0.031,
        totalFromProvider: true,
      },
    });
    const summaryUsage = makeUsage({
      input: 1500,
      output: 400,
      reasoning: 60,
      imageOutput: 10,
      totalTokens: 1900,
      cost: {
        input: 0.015,
        output: 0.04,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0.055,
        totalFromProvider: true,
      },
    });
    const deps = capturingDeps(
      fakeAssistant("MY COMPACTION PROMPT", {
        content: [
          { type: "thinking", thinking: "internal reasoning" },
          { type: "text", text: "MY COMPACTION PROMPT" },
        ],
        usage: authorUsage,
      }),
      fakeAssistant("THE SUMMARY", { usage: summaryUsage }),
    );
    const result = await modelAuthoredCompaction(
      fakeEvent({
        previousSummary: "prior summary",
        customInstructions: "keep migration IDs",
        turnPrefixMessages: [fakeUserMessage("prefix step")],
      }),
      deps,
    );

    expect(result.compaction?.summary).toBe("THE SUMMARY");
    expect(result.compaction?.firstKeptEntryId).toBe("kept-1");
    expect(result.compaction?.tokensBefore).toBe(12345);
    expect(result.compaction?.details).toEqual({
      readFiles: ["src/login.ts"],
      modifiedFiles: ["src/login.test.ts", "src/shared.ts"],
    });
    expect(result.compaction?.usage).toMatchObject({
      input: 2500,
      output: 600,
      cacheWrite: 100,
      cacheWrite1h: 50,
      reasoning: 100,
      imageOutput: 10,
      totalTokens: 3200,
      cost: {
        input: expect.closeTo(0.025, 6),
        output: expect.closeTo(0.06, 6),
        total: expect.closeTo(0.086, 6),
        totalFromProvider: true,
      },
    });

    expect(deps.authorRequests[0]).toContain("prior summary");
    expect(deps.authorRequests[0]).toContain("prefix step");
    expect(deps.authorRequests[0]).toContain("<user-focus>\nkeep migration IDs\n</user-focus>");
    expect(deps.summarizerRequests[0]).toContain("MY COMPACTION PROMPT");
    expect(deps.summarizerRequests[0]).toContain("prior summary");
    expect(deps.summarizerRequests[0]).toContain("prefix step");
  });

  it("marks combined usage totalFromProvider false unless both side calls are provider-billed", async () => {
    const providerUsage = makeUsage({
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02, totalFromProvider: true },
    });
    const catalogUsage = makeUsage({
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.03, totalFromProvider: false },
    });
    const deps = capturingDeps(
      fakeAssistant("MY PROMPT", { usage: providerUsage }),
      fakeAssistant("THE SUMMARY", { usage: catalogUsage }),
    );
    const result = await modelAuthoredCompaction(fakeEvent(), deps);
    expect(result.compaction?.usage?.cost.totalFromProvider).toBe(false);
  });

  it("never returns the compaction prompt or user focus; only the summary is stored", async () => {
    const deps = capturingDeps(fakeAssistant("SECRET PROMPT"), fakeAssistant("THE SUMMARY"));
    const result = await modelAuthoredCompaction(fakeEvent({ customInstructions: "SECRET FOCUS" }), deps);
    const serialized = JSON.stringify(result);
    expect(serialized).toContain("THE SUMMARY");
    expect(serialized).not.toContain("SECRET PROMPT");
    expect(serialized).not.toContain("SECRET FOCUS");
  });

  it("throws when the model writes an empty prompt or empty summary so the caller falls back with a warning", async () => {
    const emptyPromptDeps = capturingDeps(fakeAssistant("   "), fakeAssistant("THE SUMMARY"));
    await expect(modelAuthoredCompaction(fakeEvent(), emptyPromptDeps)).rejects.toThrow("empty text");
    expect(emptyPromptDeps.summarizerRequests).toHaveLength(0);

    const emptySummaryDeps = capturingDeps(fakeAssistant("MY PROMPT"), fakeAssistant(""));
    await expect(modelAuthoredCompaction(fakeEvent(), emptySummaryDeps)).rejects.toThrow("empty text");
    expect(emptySummaryDeps.summarizerRequests).toHaveLength(1);
  });

  it("returns { cancel: true } immediately when signal is pre-aborted without making LLM calls", async () => {
    const controller = new AbortController();
    controller.abort();
    const deps = capturingDeps(fakeAssistant("UNREACHABLE"), fakeAssistant("UNREACHABLE"));
    expect(await modelAuthoredCompaction(fakeEvent({ signal: controller.signal }), deps)).toEqual({ cancel: true });
    expect(deps.authorRequests).toHaveLength(0);
    expect(deps.summarizerRequests).toHaveLength(0);
  });

  it("returns { cancel: true } when aborted during stage A or stage B", async () => {
    const stageAController = new AbortController();
    const stageADeps: CompactionDeps = {
      authorPrompt: async () => {
        stageAController.abort();
        return fakeAssistant("PARTIAL PROMPT", { stopReason: "aborted" });
      },
      summarize: async () => fakeAssistant("UNREACHABLE"),
    };
    expect(await modelAuthoredCompaction(fakeEvent({ signal: stageAController.signal }), stageADeps)).toEqual({
      cancel: true,
    });

    const stageBController = new AbortController();
    const stageBDeps: CompactionDeps = {
      authorPrompt: async () => fakeAssistant("MY PROMPT"),
      summarize: async () => {
        stageBController.abort();
        return fakeAssistant("PARTIAL SUMMARY", { stopReason: "aborted" });
      },
    };
    expect(await modelAuthoredCompaction(fakeEvent({ signal: stageBController.signal }), stageBDeps)).toEqual({
      cancel: true,
    });
  });

  it("throws when either side call resolves with stopReason error, length, or tool calls", async () => {
    const errorDeps = capturingDeps(
      fakeAssistant("partial text", { stopReason: "error", errorMessage: "rate limited" }),
      fakeAssistant("THE SUMMARY"),
    );
    await expect(modelAuthoredCompaction(fakeEvent(), errorDeps)).rejects.toThrow("rate limited");

    const lengthDeps = capturingDeps(
      fakeAssistant("MY PROMPT"),
      fakeAssistant("truncated summary", { stopReason: "length" }),
    );
    await expect(modelAuthoredCompaction(fakeEvent(), lengthDeps)).rejects.toThrow("token cap");

    const toolCallDeps = capturingDeps(
      fakeAssistant("MY PROMPT"),
      fakeAssistant("text", {
        content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } }],
      }),
    );
    await expect(modelAuthoredCompaction(fakeEvent(), toolCallDeps)).rejects.toThrow("tool calls");
  });

  it("propagates side-call rejections so the caller can fall back", async () => {
    const deps: CompactionDeps = {
      authorPrompt: () => {
        throw new Error("api down");
      },
      summarize: () => {
        throw new Error("unreachable");
      },
    };
    await expect(modelAuthoredCompaction(fakeEvent(), deps)).rejects.toThrow("api down");
  });

  it("handles overflow-triggered compaction the same as manual compaction", async () => {
    const deps = capturingDeps(fakeAssistant("MY PROMPT"), fakeAssistant("OVERFLOW SUMMARY"));
    const result = await modelAuthoredCompaction(fakeEvent({ reason: "overflow" }), deps);
    expect(result.compaction?.summary).toBe("OVERFLOW SUMMARY");
    expect(deps.authorRequests[0]).toContain("about to be condensed by compaction");
  });
});
