import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import { ChatCompletionTool } from "openai/resources.mjs";

import { withAnswerCap, withLeastAnswerRoom } from "./checkpoint/answerRoom.js";
import {
  type CheckpointPlan,
  checkpointItem,
  checkpointOutputCap,
  checkpointPrompt,
  leaveOutOlderOutputs,
} from "./checkpoint/compact.js";
import type { CompactionCallbacks } from "./compaction.js";
import {
  describeFit,
  fitHistory,
  REQUEST_SAFETY_BUFFER,
  withShortestOutputs,
} from "./fitHistory.js";
import type { AgentLoopBudget } from "./stream/agentLoopLimits.js";
import { ContextOverflowError } from "./stream/contextOverflowError.js";
import { streamChatResponse } from "./stream/streamChatResponse.js";
import { StreamCallbacks } from "./stream/streamChatResponse.types.js";
import { logger } from "./util/logger.js";
import {
  countChatHistoryTokens,
  countText,
  countToolDefinitionTokens,
  countTotalInputTokens,
  getModelContextLimit,
  getModelMaxTokens,
  validateContextLength,
} from "./util/tokenizer.js";

// The summary request of a compaction: sized for the request after it, fit
// to the window, and sent with the turn's prefix so it reads the provider's
// cache. A checkpoint made in the background uses it as the synchronous
// compaction does.

// A summary shorter than this can't carry the work forward
const MIN_SUMMARY_TOKENS = 1_000;
// The highest max_tokens a summary is sent with, the same as a final answer's
// (FINAL_ANSWER_TOKENS)
const MAX_CAPPED_SUMMARY_TOKENS = 16_000;
// Message overhead of the summary item
const SUMMARY_ITEM_TOKENS = 10;

/** The request after the summary, which the summary must fit */
export interface NextRequest {
  systemMessage: string;
  tools: ChatCompletionTool[];
  followedBy: ChatHistoryItem[];
}

const COMPACTION_PROMPT =
  "Please provide a concise summary of our conversation so far, capturing the key context, decisions made, and current state. Format this as a single comprehensive message that preserves all important information needed to continue our work. You do not need to recap the system message, as this will remain. Make sure it is clear what the current stream of work was at the very end prior to compaction so that you can continue exactly where you left off without missing any information. Reply with the summary as text only, without calling any tools.";

/**
 * Tokens the next request leaves for the summary, by cn's estimate. The
 * summary must pass that request's check (validateContextLength), which
 * counts every message `ratio` times higher, as the provider does: so the
 * window less the answer reserve and the safety buffer, divided by `ratio`,
 * less the system prompt, the tools, what follows and the summary item
 * (`itemTokens`). A summary the provider counts no lower than cn's estimate
 * then fits however long it is written.
 */
function roomForSummary(
  model: ModelConfig,
  next: NextRequest,
  ratio: number,
  itemTokens: number,
): number {
  const rest = countTotalInputTokens({
    chatHistory: next.followedBy,
    systemMessage: next.systemMessage,
    tools: next.tools,
    model,
  });
  const input = Math.floor(
    (getModelContextLimit(model) -
      getModelMaxTokens(model) -
      REQUEST_SAFETY_BUFFER) /
      ratio,
  );
  return input - rest - itemTokens;
}

/**
 * The room a checkpoint's summary has beside the messages it keeps, as large
 * as `wanted` when it can be. A large output just read can fill the window
 * alone: the next request then gives up answer room, and after that cuts
 * the kept outputs (the session keeps them whole), rather than the summary
 * failing for want of room.
 */
function roomForCheckpoint(
  model: ModelConfig,
  next: NextRequest,
  ratio: number,
  itemTokens: number,
  wanted: number,
): number {
  const room = (answering: ModelConfig, followedBy: ChatHistoryItem[]) =>
    roomForSummary(answering, { ...next, followedBy }, ratio, itemTokens);
  const whole = Math.max(
    room(model, next.followedBy),
    room(withLeastAnswerRoom(model), next.followedBy),
  );
  return whole >= wanted
    ? whole
    : Math.max(whole, room(model, withShortestOutputs(next.followedBy)));
}

/**
 * The summary item without its summary: a checkpoint's header and exact
 * facts, or only a message's overhead for a summary of everything
 */
function summaryItemTokens(
  plan: CheckpointPlan | undefined,
  model: ModelConfig,
): number {
  return plan
    ? countChatHistoryTokens([checkpointItem(plan, "")], model)
    : SUMMARY_ITEM_TOKENS;
}

/**
 * The error for no room, with the sizes that fill the window. They are cn's
 * estimates; when the provider counts the conversation higher, the window
 * and the answer's room are given by cn's estimate as well, so the parts add
 * up.
 */
function noRoomForSummary(
  model: ModelConfig,
  next: NextRequest,
  room: number,
  ratio: number,
  facts?: number,
): string {
  const tokens = (n: number) => `${n.toLocaleString()} tokens`;
  const scaled = ratio > 1;
  const byEstimate = (n: number) =>
    `${Math.floor(n / ratio).toLocaleString()} by cn's estimate`;
  const answer = getModelMaxTokens(model);
  const window = getModelContextLimit(model);
  const parts = [
    `the system prompt (${tokens(countText(next.systemMessage))})`,
    next.tools.length > 0 &&
      `the tools (${tokens(countToolDefinitionTokens(next.tools))})`,
    next.followedBy.length > 0 &&
      `what follows the summary (${tokens(countChatHistoryTokens(next.followedBy, model))})`,
    facts !== undefined && `the checkpoint's facts (${tokens(facts)})`,
    `the room kept for the answer (${tokens(answer)}${scaled ? `, ${byEstimate(answer)}` : ""})`,
  ].filter((part): part is string => typeof part === "string");
  const counted = scaled
    ? ` (${byEstimate(window)}: the provider counts this conversation ${ratio.toFixed(2)}× higher)`
    : "";
  return `Can't compact: ${parts.join(", ")} leave ${tokens(Math.max(room, 0))} of the ${tokens(window)} window${counted} for a summary, less than the ${tokens(MIN_SUMMARY_TOKENS)} one needs. The conversation was left as it is. Raise contextLength, lower maxTokens or turn off tools you don't need.`;
}

/** The error for a summary request that can't fit: the kept parts and their sizes */
function summaryRequestTooLong(
  history: ChatHistoryItem[],
  model: ModelConfig,
  detail?: string,
): string {
  const size = (items: ChatHistoryItem[]) =>
    `${countChatHistoryTokens(items, model).toLocaleString()} tokens`;
  const newest = history.findLastIndex((item) => item.message.role === "user");
  const parts = [
    history[0]?.conversationSummary !== undefined &&
      `the previous summary (${size(history.slice(0, 1))})`,
    newest >= 0 && `the newest request (${size([history[newest]])})`,
    newest < history.length - 1 &&
      `the last step (${size(history.slice(newest + 1))})`,
  ].filter((part): part is string => typeof part === "string");
  const kept =
    parts.length > 1
      ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`
      : (parts[0] ?? "the history");
  return `Can't compact: even with tool outputs shortened and earlier messages left out, ${kept} don't fit beside the system prompt and the room kept for the answer (${detail}). The conversation was left as it is. Raise contextLength, lower maxTokens or start a new session.`;
}

/** A summary, and what its request had to leave out */
export interface CompactionSummary {
  content: string;
  /** Earlier messages the request had no room for; not in the summary */
  removed: number;
  /** Tool outputs cut to their start, or left out, in the request */
  shortened: number;
}

export interface SummaryCall {
  /** What to summarize: a checkpoint's folded messages, or all of them */
  input: ChatHistoryItem[];
  /** Checkpoint mode: the cut; none for a summary of everything */
  plan?: CheckpointPlan;
  model: ModelConfig;
  llmApi: BaseLlmApi;
  /** The request after the summary; its system prompt and tools are the turn's */
  next: NextRequest;
  controller: AbortController;
  callbacks?: CompactionCallbacks;
  /** The limits of the run that compacts, which a second call must fit */
  budget?: AgentLoopBudget;
  /** Prepared in the background: its id, and traced apart from the turn */
  preparation?: string;
  /**
   * Checkpoint mode: how much the provider counts above cn's estimate (the
   * conversation's `anchorRatio`), so the request is fit to the window as
   * the provider counts it. 1 by default.
   */
  ratio?: number;
}

/**
 * Asks for the summary. Throws, with the conversation untouched, when the
 * next request leaves too little room, when the request can't fit even
 * shortened, when the summary can't be used, or when it was cancelled
 * (an AbortError).
 */
export async function summarizeForCompaction(
  call: SummaryCall,
): Promise<CompactionSummary> {
  const { plan, model, next, controller, callbacks, ratio = 1 } = call;
  // The summary replaces the session, so it must fit the next request: that
  // request's room caps the summary's length
  const item = summaryItemTokens(plan, model);
  // A checkpoint's summary is capped at its budget plus a quarter and the
  // thinking it keeps; a summary of everything, as legacy's, only by the
  // room and MAX_CAPPED_SUMMARY_TOKENS
  const wanted = Math.min(
    MAX_CAPPED_SUMMARY_TOKENS,
    checkpointOutputCap(plan, model),
  );
  const room = plan
    ? roomForCheckpoint(model, next, ratio, item, wanted)
    : roomForSummary(model, next, ratio, item);
  if (room < MIN_SUMMARY_TOKENS) {
    const answering = plan ? withLeastAnswerRoom(model) : model;
    throw new Error(
      noRoomForSummary(answering, next, room, ratio, plan ? item : undefined),
    );
  }
  const cap = Math.min(room, wanted);
  const { model: summaryModel, thinkingOff } =
    cap < getModelMaxTokens(model)
      ? withAnswerCap(model, cap)
      : { model, thinkingOff: false };

  const compactionPrompt: ChatHistoryItem = plan
    ? checkpointPrompt(plan)
    : {
        message: { role: "user" as const, content: COMPACTION_PROMPT },
        contextItems: [],
      };

  // The same check the summary request passes, which carries the turn's
  // tools. The instruction is counted but never kept as a turn.
  const validate = (history: ChatHistoryItem[]) =>
    validateContextLength({
      chatHistory: [...history, compactionPrompt],
      model: summaryModel,
      systemMessage: next.systemMessage,
      tools: next.tools,
      safetyBuffer: REQUEST_SAFETY_BUFFER,
      // A cut of the conversation never extends its anchor: the estimate
      // scaled by the highest ratio it measured
      count: (estimate) => Math.ceil(estimate * ratio),
    });
  const fitInput = (input: ChatHistoryItem[]) => {
    const fitted = fitHistory(input, (history) => validate(history).isValid);
    if (!fitted.fits) {
      throw new Error(
        summaryRequestTooLong(
          fitted.history,
          model,
          validate(fitted.history).error,
        ),
      );
    }
    if (fitted.removed > 0 || fitted.shortened > 0) {
      logger.warn(`Compaction input too long: ${describeFit(fitted)}`);
    }
    return fitted;
  };
  let fitted = fitInput(call.input);
  let omittedOutputs = 0;

  const streamCallbacks: StreamCallbacks = {
    onContent: (content: string) => {
      callbacks?.onStreamContent?.(content);
    },
    onContentComplete: () => {
      callbacks?.onStreamComplete?.();
    },
  };

  // With the system message and tools it was fit to: this turn's, so it
  // reads the conversation from the provider's cache, and not files the
  // agent may have edited since. The summary is the text of the call it
  // returns: a call whose answer it drops streamed text as well.
  const summarize = (history: ChatHistoryItem[]) =>
    streamChatResponse(
      [...history, compactionPrompt],
      summaryModel,
      call.llmApi,
      controller,
      streamCallbacks,
      {
        isCompacting: true,
        summary: {
          systemMessage: next.systemMessage,
          tools: next.tools,
          thinkingOff,
          runBudget: call.budget,
          preparation: call.preparation,
        },
      },
    );

  // Checkpoint mode, when the provider still finds the request too long: the
  // older tool outputs left out, then the fit again, then one more call
  const summarizeWithRetry = async () => {
    try {
      return await summarize(fitted.history);
    } catch (error) {
      const shrunk =
        plan && error instanceof ContextOverflowError
          ? leaveOutOlderOutputs(fitted.history)
          : undefined;
      if (!shrunk) {
        throw error;
      }
      omittedOutputs = shrunk.omitted;
      fitted = fitInput(shrunk.history);
      return summarize(fitted.history);
    }
  };

  const content = await summarizeWithRetry();
  // An aborted stream returns its partial text: never keep it
  if (controller.signal.aborted) {
    const cancelled = new Error("Compaction cancelled");
    cancelled.name = "AbortError";
    throw cancelled;
  }
  return {
    content,
    removed: fitted.removed,
    shortened: fitted.shortened + omittedOutputs,
  };
}
