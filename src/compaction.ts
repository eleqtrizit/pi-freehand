import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  serializeConversation,
} from "@earendil-works/pi-coding-agent";

/**
 * Model-authored compaction (Freehand-style): every compaction's summarizer
 * instructions are written by the model itself, from its own history.
 *
 * Invariant: the compaction prompt exists only inside two throwaway model side
 * calls. It is never a tool argument, never a session entry, never returned to
 * the session. Only the resulting summary is stored (by pi, in the
 * CompactionEntry this hook returns).
 *
 * Flow inside the session_before_compact hook:
 *
 *   Side call A: the model sees the history that is about to be summarized
 *   (plus its previous summary) and writes the compaction prompt.
 *
 *   Side call B: a summarizer call runs that prompt over the same history and
 *   produces the summary.
 *
 * Both calls are one-off requests resolved through the model registry. Nothing
 * they say is appended anywhere; on failure we return undefined and pi falls
 * back to its default compaction.
 */

/** What the model is asked in side call A. Factual; the model decides the rest. */
export const PROMPT_AUTHOR_ASK = `You are the assistant model working in this session. The history below is about to be condensed by compaction: a summarizer will replace it in your context with a summary it produces.

Write the complete instructions for that summarizer. You decide everything about the summary: what matters, what structure it takes, what must be kept verbatim, and what can be dropped.

Output only the instructions, addressed to the summarizer. They are used as-is, immediately, and are never stored in the session.`;

/** Injected model access; index.ts wires these to ctx.modelRegistry. */
export interface CompactionDeps {
  /** Side call A: send a user message, return the response text. */
  authorPrompt: (requestText: string, signal: AbortSignal) => Promise<AssistantMessage>;
  /** Side call B: run the model-authored prompt over the history, return the assistant message. */
  summarize: (summarizerText: string, signal: AbortSignal) => Promise<AssistantMessage>;
}

/** Pure builder: side call A's user message, from the compaction preparation. */
export function buildPromptAuthorMessage(conversationText: string, previousSummary: string | undefined): string {
  const previous = previousSummary ? `\n\n<previous-summary>\n${previousSummary}\n</previous-summary>` : "";
  return `${PROMPT_AUTHOR_ASK}\n\n<conversation>\n${conversationText}\n</conversation>${previous}\n\nWrite the summarizer instructions now.`;
}

/** Pure builder: side call B's user message. The model prompt is the whole instruction set. */
export function buildSummarizerMessage(
  compactionPrompt: string,
  conversationText: string,
  previousSummary: string | undefined,
): string {
  const previous = previousSummary ? `\n\n<previous-summary>\n${previousSummary}\n</previous-summary>` : "";
  return `<instructions>\n${compactionPrompt}\n</instructions>\n\n<conversation>\n${conversationText}\n</conversation>${previous}\n\nProduce the summary now. Output only the summary.`;
}

/** The history the model sees: everything compaction will summarize, in order. */
export function conversationToSummarize(event: SessionBeforeCompactEvent): string {
  const { messagesToSummarize, turnPrefixMessages } = event.preparation;
  return serializeConversation(convertToLlm([...messagesToSummarize, ...turnPrefixMessages]));
}

function responseText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/**
 * Runs both side calls and returns the compaction pi should store, or undefined
 * to fall back to pi's default compaction. The compaction prompt never leaves
 * this function's locals except into the side calls.
 *
 * @throws When either side call fails; the caller decides the fallback.
 */
export async function modelAuthoredCompaction(
  event: SessionBeforeCompactEvent,
  deps: CompactionDeps,
): Promise<SessionBeforeCompactResult | undefined> {
  const { preparation, signal } = event;
  const conversationText = conversationToSummarize(event);

  const authorResponse = await deps.authorPrompt(
    buildPromptAuthorMessage(conversationText, preparation.previousSummary),
    signal,
  );
  const compactionPrompt = responseText(authorResponse);
  if (!compactionPrompt || signal.aborted) {
    return undefined;
  }

  const summaryResponse = await deps.summarize(
    buildSummarizerMessage(compactionPrompt, conversationText, preparation.previousSummary),
    signal,
  );
  const summary = responseText(summaryResponse);
  if (!summary || signal.aborted) {
    return undefined;
  }

  return {
    compaction: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      usage: summaryResponse.usage,
      details: {
        readFiles: [...preparation.fileOps.read],
        modifiedFiles: [...preparation.fileOps.written, ...preparation.fileOps.edited],
      },
    },
  };
}
