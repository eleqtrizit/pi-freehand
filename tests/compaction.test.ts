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
  reason?: SessionBeforeCompactEvent["reason"];
  turnPrefixMessages?: PrepMessage[];
  signal?: AbortSignal;
  fileOps?: SessionBeforeCompactEvent["preparation"]["fileOps"];
}): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    reason: overrides?.reason ?? "manual",
    willRetry: false,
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
  it("side call A contains the ask, the conversation, and the previous summary", () => {
    const message = buildPromptAuthorMessage("[User]: fix the login bug", "old summary text");
    expect(message).toContain(PROMPT_AUTHOR_ASK);
    expect(message).toContain("<conversation>");
    expect(message).toContain("[User]: fix the login bug");
    expect(message).toContain("<previous-summary>");
    expect(message).toContain("old summary text");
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
  it("runs both side calls, combines usage, deduplicates file lists, and stores only the summary", async () => {
    const authorUsage = makeUsage({
      input: 1000,
      output: 200,
      totalTokens: 1200,
      cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
    });
    const summaryUsage = makeUsage({
      input: 1500,
      output: 400,
      totalTokens: 1900,
      cost: { input: 0.015, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.055 },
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
      fakeEvent({ previousSummary: "prior summary", turnPrefixMessages: [fakeUserMessage("prefix step")] }),
      deps,
    );

    expect(result?.compaction?.summary).toBe("THE SUMMARY");
    expect(result?.compaction?.firstKeptEntryId).toBe("kept-1");
    expect(result?.compaction?.tokensBefore).toBe(12345);
    expect(result?.compaction?.details).toEqual({
      readFiles: ["src/login.ts"],
      modifiedFiles: ["src/login.test.ts", "src/shared.ts"],
    });
    expect(result?.compaction?.usage).toMatchObject({
      input: 2500,
      output: 600,
      totalTokens: 3100,
      cost: {
        input: expect.closeTo(0.025, 6),
        output: expect.closeTo(0.06, 6),
        total: expect.closeTo(0.085, 6),
      },
    });

    expect(deps.authorRequests[0]).toContain("prior summary");
    expect(deps.authorRequests[0]).toContain("prefix step");
    expect(deps.summarizerRequests[0]).toContain("MY COMPACTION PROMPT");
    expect(deps.summarizerRequests[0]).toContain("prior summary");
    expect(deps.summarizerRequests[0]).toContain("prefix step");
  });

  it("never returns the compaction prompt; only the summary is stored", async () => {
    const deps = capturingDeps(fakeAssistant("SECRET PROMPT"), fakeAssistant("THE SUMMARY"));
    const result = await modelAuthoredCompaction(fakeEvent(), deps);
    const serialized = JSON.stringify(result);
    expect(serialized).toContain("THE SUMMARY");
    expect(serialized).not.toContain("SECRET PROMPT");
  });

  it("falls back when the model writes an empty prompt or empty summary", async () => {
    const emptyPromptDeps = capturingDeps(fakeAssistant("   "), fakeAssistant("THE SUMMARY"));
    expect(await modelAuthoredCompaction(fakeEvent(), emptyPromptDeps)).toBeUndefined();
    expect(emptyPromptDeps.summarizerRequests).toHaveLength(0);

    const emptySummaryDeps = capturingDeps(fakeAssistant("MY PROMPT"), fakeAssistant(""));
    expect(await modelAuthoredCompaction(fakeEvent(), emptySummaryDeps)).toBeUndefined();
    expect(emptySummaryDeps.summarizerRequests).toHaveLength(1);
  });

  it("returns undefined silently when aborted via signal or stopReason", async () => {
    const controller = new AbortController();
    const deps: CompactionDeps = {
      authorPrompt: async () => {
        controller.abort();
        return fakeAssistant("PARTIAL PROMPT", { stopReason: "aborted" });
      },
      summarize: async () => fakeAssistant("UNREACHABLE"),
    };
    expect(await modelAuthoredCompaction(fakeEvent({ signal: controller.signal }), deps)).toBeUndefined();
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
    expect(result?.compaction?.summary).toBe("OVERFLOW SUMMARY");
    expect(deps.authorRequests[0]).toContain("about to be condensed by compaction");
  });
});
