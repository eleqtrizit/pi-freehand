import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  serializeConversation,
} from "@earendil-works/pi-coding-agent";

export const PROMPT_AUTHOR_ASK = `You are the assistant model working in this session. The history below is about to be condensed by compaction: a summarizer will replace it in your context with a summary it produces.

Write the complete instructions for that summarizer. You decide everything about the summary: what matters, what structure it takes, what must be kept verbatim, and what can be dropped.

Output only the instructions, addressed to the summarizer. They are used as-is, immediately, and are never stored in the session.`;

export interface CompactionDeps {
  authorPrompt: (requestText: string, signal: AbortSignal) => Promise<AssistantMessage>;
  summarize: (summarizerText: string, signal: AbortSignal) => Promise<AssistantMessage>;
}

export function buildPromptAuthorMessage(
  conversationText: string,
  previousSummary: string | undefined,
  customInstructions?: string,
): string {
  const previous = previousSummary ? `\n\n<previous-summary>\n${previousSummary}\n</previous-summary>` : "";
  const focus = customInstructions?.trim();
  const userFocus = focus ? `\n\n<user-focus>\n${focus}\n</user-focus>` : "";
  return `${PROMPT_AUTHOR_ASK}\n\n<conversation>\n${conversationText}\n</conversation>${previous}${userFocus}\n\nWrite the summarizer instructions now.`;
}

export function buildSummarizerMessage(
  compactionPrompt: string,
  conversationText: string,
  previousSummary: string | undefined,
): string {
  const previous = previousSummary ? `\n\n<previous-summary>\n${previousSummary}\n</previous-summary>` : "";
  return `<instructions>\n${compactionPrompt}\n</instructions>\n\n<conversation>\n${conversationText}\n</conversation>${previous}\n\nProduce the summary now. Output only the summary.`;
}

export function conversationToSummarize(event: SessionBeforeCompactEvent): string {
  const { messagesToSummarize, turnPrefixMessages } = event.preparation;
  return serializeConversation(convertToLlm([...messagesToSummarize, ...turnPrefixMessages]));
}

type ExtractedText = { aborted: true } | { aborted: false; text: string };

function extractCompactionText(message: AssistantMessage, stage: string, signal: AbortSignal): ExtractedText {
  if (signal.aborted || message.stopReason === "aborted") {
    return { aborted: true };
  }
  if (message.stopReason === "error") {
    throw new Error(`${stage} failed: ${message.errorMessage || "Unknown error"}`);
  }
  if (message.stopReason === "length") {
    throw new Error(`${stage} failed: generation hit the token cap and is incomplete`);
  }
  if (message.content.some((block) => block.type === "toolCall")) {
    throw new Error(`${stage} failed: model returned tool calls instead of text`);
  }
  const text = message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  if (!text) {
    throw new Error(`${stage} failed: model returned empty text`);
  }
  return { aborted: false, text };
}

function combineUsage(first: Usage, second: Usage): Usage {
  return {
    input: first.input + second.input,
    output: first.output + second.output,
    cacheRead: first.cacheRead + second.cacheRead,
    cacheWrite: first.cacheWrite + second.cacheWrite,
    ...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
      ? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
      : {}),
    ...(first.reasoning !== undefined || second.reasoning !== undefined
      ? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
      : {}),
    ...(first.imageOutput !== undefined || second.imageOutput !== undefined
      ? { imageOutput: (first.imageOutput ?? 0) + (second.imageOutput ?? 0) }
      : {}),
    totalTokens: first.totalTokens + second.totalTokens,
    cost: {
      input: first.cost.input + second.cost.input,
      output: first.cost.output + second.cost.output,
      cacheRead: first.cost.cacheRead + second.cost.cacheRead,
      cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
      total: first.cost.total + second.cost.total,
      totalFromProvider: first.cost.totalFromProvider === true && second.cost.totalFromProvider === true,
    },
  };
}

export async function modelAuthoredCompaction(
  event: SessionBeforeCompactEvent,
  deps: CompactionDeps,
): Promise<SessionBeforeCompactResult> {
  const { preparation, signal, customInstructions } = event;
  if (signal.aborted) {
    return { cancel: true };
  }
  const conversationText = conversationToSummarize(event);

  const authorResponse = await deps.authorPrompt(
    buildPromptAuthorMessage(conversationText, preparation.previousSummary, customInstructions),
    signal,
  );
  const promptResult = extractCompactionText(authorResponse, "Compaction prompt authoring", signal);
  if (promptResult.aborted) {
    return { cancel: true };
  }

  const summaryResponse = await deps.summarize(
    buildSummarizerMessage(promptResult.text, conversationText, preparation.previousSummary),
    signal,
  );
  const summaryResult = extractCompactionText(summaryResponse, "Compaction summarization", signal);
  if (summaryResult.aborted) {
    return { cancel: true };
  }

  const modifiedSet = new Set([...preparation.fileOps.written, ...preparation.fileOps.edited]);
  const modifiedFiles = [...modifiedSet].sort();
  const readFiles = [...preparation.fileOps.read].filter((file) => !modifiedSet.has(file)).sort();

  return {
    compaction: {
      summary: summaryResult.text,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      usage: combineUsage(authorResponse.usage, summaryResponse.usage),
      details: {
        readFiles,
        modifiedFiles,
      },
    },
  };
}
