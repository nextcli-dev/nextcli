import type { ModelConfig } from "@nextcli/config-yaml";
import {
  anchoredTokens,
  type AnchoredTokens,
  compactionPolicy,
  type CompactionPolicy,
  type EngineState,
  hashText,
  initialEngineState,
  makeAnchor,
  onCall,
  onUserTurn,
  type UsageAnchor,
} from "@nextcli/context";
import type { ChatHistoryItem } from "core/index.js";
import type { ChatCompletionTool } from "openai/resources/chat/completions.mjs";

import {
  countTotalInputTokens,
  getModelContextLimit,
  getModelMaxTokens,
  historySentToModel,
} from "../util/tokenizer.js";

import { isCheckpointMode } from "./mode.js";
import type { CheckpointPreparation } from "./preparation.js";

/**
 * What checkpoint compaction remembers about one conversation: the provider's
 * count of its last request and the engine's limits for the turn. The main
 * session has one; each subagent run gets its own.
 */
export interface CheckpointState {
  anchor?: UsageAnchor;
  engine: EngineState;
  /**
   * The compaction before a user message already started its turn, so the
   * run that answers it keeps what that compaction recorded
   */
  turnBegun?: boolean;
  /** A checkpoint summary being made in the background, at most one */
  preparation?: CheckpointPreparation;
}

export function createCheckpointState(): CheckpointState {
  return { engine: initialEngineState() };
}

let session = createCheckpointState();

/** The main session's state */
export function sessionCheckpointState(): CheckpointState {
  return session;
}

/** /clear and /resume: the state belongs to a different history */
export function clearSessionCheckpointState(): void {
  session.preparation?.cancel();
  session = createCheckpointState();
}

/**
 * Before a user message is sent (the TUI's send, a headless turn): its
 * turn's limits start over ahead of the compaction that may run first
 */
export function beginCheckpointTurn(state: CheckpointState): void {
  state.engine = onUserTurn(state.engine);
  state.turnBegun = true;
}

/**
 * The state an agent run uses in checkpoint mode, with its per-turn limits
 * reset (a run answers one user message) unless the compaction before the
 * message already did: the main session's while its history service is in
 * use, else (a subagent runs while the executor holds the session's service
 * not ready) one of the run's own, so a subagent never moves the session's
 * anchor or limits. Undefined in legacy mode.
 */
export function startCheckpointRun(
  mainSession: boolean,
): CheckpointState | undefined {
  if (!isCheckpointMode()) {
    return undefined;
  }
  const state = mainSession
    ? sessionCheckpointState()
    : createCheckpointState();
  if (state.turnBegun) {
    state.turnBegun = false;
  } else {
    state.engine = onUserTurn(state.engine);
  }
  return state;
}

/** One more model call in the run, for the pause after a failure */
export function countCheckpointCall(state: CheckpointState | undefined): void {
  if (state) {
    state.engine = onCall(state.engine);
  }
}

/** The compaction policy for a model: its window and output reserve */
export function policyFor(model: ModelConfig): CompactionPolicy {
  return compactionPolicy({
    window: getModelContextLimit(model),
    outputReserve: getModelMaxTokens(model),
  });
}

/** The request's model, system prompt and tools: a new one breaks the anchor */
export function prefixKey(
  model: ModelConfig,
  systemMessage: string | undefined,
  tools: ChatCompletionTool[] | undefined,
): string {
  return hashText(
    JSON.stringify([
      `${model.provider}/${model.model}`,
      systemMessage ?? "",
      tools ?? [],
    ]),
  );
}

export interface RequestShape {
  model: ModelConfig;
  chatHistory: ChatHistoryItem[];
  systemMessage?: string;
  tools?: ChatCompletionTool[];
}

/**
 * The input tokens a request will use: the provider's count of the last
 * request plus what was added since, or the estimate scaled the same way
 * when the anchor no longer applies. The estimate is the one the request's
 * own fit check makes.
 */
export function requestTokens(
  state: CheckpointState,
  request: RequestShape,
): AnchoredTokens {
  return anchoredTokens(state.anchor, {
    estimate: countTotalInputTokens(request),
    prefixKey: prefixKey(request.model, request.systemMessage, request.tools),
    history: historySentToModel(request.chatHistory),
  });
}

/**
 * The provider's count of a request, from cn's `estimate` of it, as the
 * trigger counts (`requestTokens`): what it measured at the anchor plus
 * what was added since, or, for a request that doesn't extend the anchor (a
 * shortened, compacted or summary request), the estimate scaled by the
 * highest ratio the conversation measured
 */
export function providerTokens(
  state: CheckpointState,
  request: RequestShape,
  estimate: number,
): number {
  return anchoredTokens(state.anchor, {
    estimate,
    prefixKey: prefixKey(request.model, request.systemMessage, request.tools),
    history: historySentToModel(request.chatHistory),
  }).tokens;
}

/**
 * After a call: anchors the provider's prompt count, when it reported one,
 * for a request of the conversation's own (not a summary) that was sent
 * whole (not shortened to fit, not interrupted)
 */
export function recordKeptCall(
  call: RequestShape & {
    checkpoint?: CheckpointState;
    isCompacting?: boolean;
    abortController: AbortController;
  },
  fitted: { removed: number; shortened: number },
  usage: { prompt_tokens?: unknown } | null | undefined,
  estimate: number | undefined,
): void {
  const promptTokens = usage?.prompt_tokens;
  if (
    call.checkpoint &&
    !call.isCompacting &&
    !call.abortController.signal.aborted &&
    fitted.removed === 0 &&
    fitted.shortened === 0 &&
    typeof promptTokens === "number"
  ) {
    recordAnchor(call.checkpoint, {
      model: call.model,
      chatHistory: call.chatHistory,
      systemMessage: call.systemMessage,
      tools: call.tools,
      promptTokens,
      estimate: estimate ?? 0,
    });
  }
}

/**
 * Records the provider's count of a request the conversation kept, next to
 * the estimate the request's fit check made of the same request, keeping
 * the highest ratio the conversation measured under the same prefix.
 */
export function recordAnchor(
  state: CheckpointState,
  request: RequestShape & { promptTokens: number; estimate: number },
): void {
  if (request.promptTokens <= 0 || request.estimate <= 0) {
    return;
  }
  state.anchor = makeAnchor({
    promptTokens: request.promptTokens,
    estimate: request.estimate,
    prefixKey: prefixKey(request.model, request.systemMessage, request.tools),
    history: historySentToModel(request.chatHistory),
    previous: state.anchor,
  });
}
