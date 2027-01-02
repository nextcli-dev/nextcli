import type { ChatHistoryItem } from "@nextcli/chat-contracts";

import { answerRoomLeft } from "../checkpoint/answerRoom.js";
import { fitCounter } from "../checkpoint/state.js";
import {
  describeFit,
  fitHistory,
  type FittedHistory,
  REQUEST_SAFETY_BUFFER,
} from "../fitHistory.js";
import { logger } from "../util/logger.js";
import {
  historySentToModel,
  validateContextLength,
} from "../util/tokenizer.js";

import type { ProcessStreamingResponseOptions } from "./streamChatResponse.types.js";

/** A request's history as it is sent, and how its length was counted */
interface FittedRequest extends Omit<FittedHistory, "fits"> {
  /** The input as the fit counted it */
  inputTokens: number;
  /** cn's own estimate of it, before the provider's count corrected it */
  estimate?: number;
  /** The call's max_tokens when it isn't the model's own */
  maxTokens?: number;
}

/**
 * Fits one model call to the window, system message and tools included; the
 * session keeps everything. Checkpoint mode counts as the provider does, as
 * its trigger (by the conversation's anchor), and gives up answer room before
 * it cuts the history, so the next request and the summary still extend this
 * one. A summary request is sent whole or fails.
 */
export function fitRequest(
  options: ProcessStreamingResponseOptions,
): FittedRequest {
  const { model, tools, systemMessage, checkpoint, callbacks } = options;
  const countFit =
    checkpoint &&
    fitCounter(checkpoint, {
      model,
      chatHistory: options.chatHistory,
      systemMessage,
      tools,
    });
  const validate = (history: ChatHistoryItem[], answering = model) =>
    validateContextLength({
      chatHistory: history,
      model: answering,
      safetyBuffer: REQUEST_SAFETY_BUFFER,
      systemMessage,
      tools,
      count: countFit && countFit(history),
    });

  const sent = historySentToModel(options.chatHistory);
  const whole = validate(sent);
  const uncut = {
    history: sent,
    removed: 0,
    shortened: 0,
    inputTokens: whole.inputTokens ?? 0,
    estimate: whole.estimate,
    maxTokens: options.maxTokens,
  };
  if (whole.isValid) {
    return uncut;
  }
  if (checkpoint && options.maxTokens === undefined) {
    const maxTokens = answerRoomLeft(model, (answering) =>
      validate(sent, answering),
    );
    if (maxTokens !== undefined) {
      return { ...uncut, maxTokens };
    }
  }

  const fitted = options.isCompacting
    ? uncut
    : fitHistory(sent, (history) => validate(history).isValid);
  const validation = validate(fitted.history);
  if (!validation.isValid) {
    throw new Error(`Context length validation failed: ${validation.error}`);
  }
  const notice = `Context window full: in this request, ${describeFit(fitted)}. The session keeps them in full.`;
  logger.warn(notice);
  callbacks?.onSystemMessage?.(notice);
  return {
    history: fitted.history,
    removed: fitted.removed,
    shortened: fitted.shortened,
    inputTokens: validation.inputTokens ?? 0,
    estimate: validation.estimate,
    maxTokens: options.maxTokens,
  };
}
