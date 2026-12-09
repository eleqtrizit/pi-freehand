import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentMessage, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  buildPromptAuthorMessage,
  buildSummarizerMessage,
  type CompactionDeps,
  conversationToSummarize,
  modelAuthoredCompaction,
  PROMPT_AUTHOR_ASK,
} from "../src/compaction.ts";

function fakeAssistant(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test-model",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
    stopReason: "stop",
    timestamp: Date.now(),
  } as AssistantMessage;
}

function fakeUserMessage(text: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as AgentMessage;
}

function fakeEvent(overrides?: {
  previousSummary?: string;
  reason?: SessionBeforeCompactEvent["reason"];
}): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    reason: overrides?.reason ?? "manual",
    willRetry: false,
    signal: new AbortController().signal,
    branchEntries: [],
    preparation: {
      firstKeptEntryId: "kept-1",
      messagesToSummarize: [fakeUserMessage("fix the login bug"), fakeUserMessage("run the tests")],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 12345,
      previousSummary: overrides?.previousSummary,
      fileOps: {
        read: new Set(["src/login.ts"]),
        written: new Set(["src/login.test.ts"]),
        edited: new Set(),
      },
      settings: {
        enabled: true,
        reserveTokens: 16384,
        keepRecentTokens: 20000,
      },
    },
  };
}

/** Capturing deps: records side-call texts, returns scripted responses. */
function capturingDeps(
  promptResponse: string,
  summaryResponse: string,
): CompactionDeps & { authorRequests: string[]; summarizerRequests: string[] } {
  const authorRequests: string[] = [];
  const summarizerRequests: string[] = [];
  return {
    authorRequests,
    summarizerRequests,
    authorPrompt: async (text) => {
      authorRequests.push(text);
      return fakeAssistant(promptResponse);
    },
    summarize: async (text) => {
      summarizerRequests.push(text);
      return fakeAssistant(summaryResponse);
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

  it("side call B carries the model prompt as the whole instruction set", () => {
    const message = buildSummarizerMessage("PRIORITY: keep file paths verbatim", "conversation text", undefined);
    expect(message).toContain("<instructions>");
    expect(message).toContain("PRIORITY: keep file paths verbatim");
    expect(message).toContain("<conversation>");
    expect(message).not.toContain("Goal");
  });

  it("conversationToSummarize serializes the messages about to be summarized", () => {
    const text = conversationToSummarize(fakeEvent());
    expect(text).toContain("fix the login bug");
    expect(text).toContain("run the tests");
  });
});

describe("modelAuthoredCompaction", () => {
  it("uses the model-authored prompt for the summarizer and returns the summary for storage", async () => {
    const deps = capturingDeps("MY COMPACTION PROMPT", "THE SUMMARY");
    const result = await modelAuthoredCompaction(fakeEvent(), deps);

    expect(result?.compaction?.summary).toBe("THE SUMMARY");
    expect(result?.compaction?.firstKeptEntryId).toBe("kept-1");
    expect(result?.compaction?.tokensBefore).toBe(12345);
    expect(result?.compaction?.details).toEqual({
      readFiles: ["src/login.ts"],
      modifiedFiles: ["src/login.test.ts"],
    });

    expect(deps.summarizerRequests[0]).toContain("MY COMPACTION PROMPT");
    expect(deps.summarizerRequests[0]).toContain("fix the login bug");
  });

  it("never returns the compaction prompt; only the summary is stored", async () => {
    const deps = capturingDeps("SECRET PROMPT", "THE SUMMARY");
    const result = await modelAuthoredCompaction(fakeEvent(), deps);
    const serialized = JSON.stringify(result);
    expect(serialized).toContain("THE SUMMARY");
    expect(serialized).not.toContain("SECRET PROMPT");
  });

  it("falls back (returns nothing for pi's default compaction) when the model writes no prompt", async () => {
    const deps = capturingDeps("", "THE SUMMARY");
    const result = await modelAuthoredCompaction(fakeEvent(), deps);
    expect(result).toBeUndefined();
    expect(deps.summarizerRequests).toHaveLength(0);
  });

  it("propagates side-call failures so the caller can fall back", async () => {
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
    const deps = capturingDeps("MY PROMPT", "OVERFLOW SUMMARY");
    const result = await modelAuthoredCompaction(fakeEvent({ reason: "overflow" }), deps);
    expect(result?.compaction?.summary).toBe("OVERFLOW SUMMARY");
    expect(deps.authorRequests[0]).toContain("about to be condensed by compaction");
  });
});
