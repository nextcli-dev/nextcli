import type { ChatHistoryItem } from "@nextcli/chat-contracts";

import { logger } from "../util/logger.js";

import { addUserMessage } from "./streamChatResponse.helpers.js";

/** Sent once when a run that must answer ends a turn with nothing to say. */
export const EMPTY_ANSWER_PROMPT =
  "Your last reply was empty. Write your final answer now.";

// Set by `cn -p --format json` and a `cn review --readonly` worker: the run
// must end with an answer, and nobody is there to ask for one.
let answerRequired = false;

export function requireFinalAnswer(required: boolean): void {
  answerRequired = required;
}

/**
 * Whether a headless run ends at a refused tool call: not when it must still
 * answer, since the refusal is in the history and the model can go on
 */
export function endsAtRefusal(refused: boolean): boolean {
  return refused && !answerRequired;
}

export interface CallEnd {
  finishReason?: string;
  outputTokens?: number;
}

/**
 * How the last two model calls ended, from their stream chunks. Two, because
 * an empty answer is followed by one more call that asks for it, and that
 * call can stop normally after the first one was cut off.
 */
let lastCallEnd: CallEnd = {};
let previousCallEnd: CallEnd = {};

/** Adds the finish reason and output tokens a stream chunk reports. */
export function readCallEnd(
  callEnd: CallEnd,
  chunk: {
    choices?: { finish_reason?: string | null }[];
    usage?: { completion_tokens?: number } | null;
  },
): CallEnd {
  return {
    finishReason: chunk.choices?.[0]?.finish_reason || callEnd.finishReason,
    outputTokens: chunk.usage?.completion_tokens ?? callEnd.outputTokens,
  };
}

/**
 * Notes how a finished model call ended; the one before it is kept. Set once
 * per call, after its stream, so parallel subagent streams don't mix chunks.
 */
export function endCall(callEnd: CallEnd): void {
  previousCallEnd = lastCallEnd;
  lastCallEnd = callEnd;
}

/** Forgets both calls, at the start of a run. */
export function forgetCallEnds(): void {
  lastCallEnd = {};
  previousCallEnd = {};
}

/**
 * Why a run gave no answer, when the empty call or the one before the
 * follow-up ran out of output tokens: the provider's cap can be spent on
 * thinking before any text is written.
 *
 * @param calls how the run's last two calls ended, newest first: by default
 * the process's last two. A subagent passes its own, which no summary or
 * other run's call overwrites.
 */
export function outputCapMessage(
  calls: CallEnd[] = [lastCallEnd, previousCallEnd],
): string | undefined {
  const cutOff = calls.find((call) => call.finishReason === "length");
  if (!cutOff) {
    return undefined;
  }
  const tokens =
    cutOff.outputTokens === undefined
      ? "all its output tokens"
      : `all its output tokens (${cutOff.outputTokens})`;
  return `The model used ${tokens} before writing an answer. Raise the output limit (maxTokens) for this model.`;
}

/** Sent after a compaction, so the next call answers a user turn */
export const COMPACTION_NEXT_PROMPT =
  "Continue from where the summary above leaves off. Don't redo work it lists as done.";

/**
 * After a compaction the history ends with the summary, an assistant
 * message. Without a user turn after it, a run that was calling tools went on
 * calling them with no thinking and never answered (AI review run
 * 43834678832).
 */
export function resumeAfterCompaction(
  chatHistory: ChatHistoryItem[],
  ownHistory = false,
): ChatHistoryItem[] {
  logger.debug("Continuing after compaction");
  // A copy: without the history service, addUserMessage appends in place
  return addUserMessage([...chatHistory], COMPACTION_NEXT_PROMPT, ownHistory);
}

/** What one turn of the agent loop carries into the next. */
export interface TurnState {
  /** The model was already asked for a missing answer */
  askedForAnswer: boolean;
}

/**
 * Decides whether the loop runs again after a model response with no tool
 * calls left to run. It runs again once when an answer is required and the
 * model wrote nothing.
 *
 * @param mustAnswer this run must answer whatever the process requires: a
 * subagent, whose answer is its report to the main session
 */
export function continueAfterResponse(
  turn: TurnState,
  response: {
    shouldContinue: boolean;
    content: string;
    chatHistory: ChatHistoryItem[];
  },
  ownHistory = false,
  mustAnswer = false,
): { continue: boolean; chatHistory: ChatHistoryItem[] } {
  const { shouldContinue, content, chatHistory } = response;
  if (shouldContinue) {
    return { continue: true, chatHistory };
  }
  if (
    (answerRequired || mustAnswer) &&
    !content.trim() &&
    !turn.askedForAnswer
  ) {
    turn.askedForAnswer = true;
    logger.debug("Empty final turn, asking for the answer");
    return {
      continue: true,
      chatHistory: addUserMessage(chatHistory, EMPTY_ANSWER_PROMPT, ownHistory),
    };
  }
  return { continue: false, chatHistory };
}
