import type { ModelConfig } from "@nextcli/config-yaml";

import { REQUEST_SAFETY_BUFFER } from "../fitHistory.js";
import { thinkingBudgetOf } from "../stream/streamChatResponse.types.js";
import {
  getModelMaxTokens,
  type validateContextLength,
} from "../util/tokenizer.js";

// The room a request keeps for its answer (max_tokens). Checkpoint mode gives
// some of it up before it cuts the conversation: a cut request no longer
// starts as the one before it did, so the summary made from the conversation
// misses the provider's cache.

/**
 * The model with its answer capped at maxTokens. Thinking is kept only when
 * the adapter would send the turn's budget unchanged under the cap, whether
 * it comes from a configured budget, the effort or the thinking mode: a
 * different budget misses the turn's cached messages, and a budget clamped
 * to the cap leaves the answer no room. Otherwise the request goes without
 * thinking.
 */
export function withAnswerCap(
  model: ModelConfig,
  maxTokens: number,
): { model: ModelConfig; thinkingOff: boolean } {
  const { reasoningBudgetTokens, ...options } =
    model.defaultCompletionOptions ?? {};
  const keepsBudget =
    thinkingBudgetOf(model, maxTokens) === thinkingBudgetOf(model);
  return {
    model: {
      ...model,
      defaultCompletionOptions: {
        ...options,
        maxTokens,
        ...(keepsBudget &&
          reasoningBudgetTokens !== undefined && { reasoningBudgetTokens }),
      },
    },
    thinkingOff: !keepsBudget,
  };
}

/**
 * The model with the least room a request of the conversation may leave for
 * its answer: half of its output reserve, a thinking budget left out of the
 * halving. The model as it is when that would change the budget it sends.
 */
export function withLeastAnswerRoom(model: ModelConfig): ModelConfig {
  const thinking = thinkingBudgetOf(model);
  const reserve = getModelMaxTokens(model);
  const capped = withAnswerCap(
    model,
    thinking + Math.ceil((reserve - thinking) / 2),
  );
  return capped.thinkingOff ? model : capped.model;
}

/**
 * The max_tokens that lets a request too long for its whole output reserve go
 * out uncut: what it leaves of the window, when that is at least
 * `withLeastAnswerRoom`'s. Undefined when the request must be cut instead.
 * @param check The request's length check, with the model's output reserve
 */
export function answerRoomLeft(
  model: ModelConfig,
  check: (model: ModelConfig) => ReturnType<typeof validateContextLength>,
): number | undefined {
  const { isValid, contextLimit, inputTokens } = check(
    withLeastAnswerRoom(model),
  );
  return isValid && contextLimit !== undefined && inputTokens !== undefined
    ? contextLimit - inputTokens - REQUEST_SAFETY_BUFFER
    : undefined;
}
