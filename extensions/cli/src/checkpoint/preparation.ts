import { randomUUID } from "node:crypto";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import type { ModelConfig } from "@nextcli/config-yaml";
import {
  anchorRatio,
  decide,
  DecisionKind,
  isPreparedValid,
  onFailed,
  Preparation,
  prepareCheckpoint,
  type PreparedCheckpoint,
  summaryBudget,
  summaryOutputCap,
} from "@nextcli/context";
import type { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatCompletionTool } from "openai/resources/chat/completions.mjs";

import {
  type CompactionSummary,
  summarizeForCompaction,
} from "../compactionRequest.js";
import type { AgentLoopBudget } from "../stream/agentLoopLimits.js";
import { estimateFinalAnswerCost } from "../stream/streamChatResponse.helpers.js";
import { thinkingBudgetOf } from "../stream/streamChatResponse.types.js";
import { traceEnabled, traceEvent } from "../trace/trace.js";
import { registerAbortController } from "../util/abortRegistry.js";
import { logger } from "../util/logger.js";
import { historySentToModel } from "../util/tokenizer.js";

import { type CheckpointPlan, foldableNow, planCheckpoint } from "./compact.js";
import { isCheckpointMode } from "./mode.js";
import {
  type CheckpointState,
  countCheckpointCall,
  policyFor,
  prefixKey,
  requestTokens,
  startCheckpointRun,
  trackPreparation,
  untilRecorded,
} from "./state.js";

/** Why a prepared summary was never committed, for the trace */
export enum DropReason {
  /** The history or the request's prefix changed since it was made */
  Stale = "stale",
  /** Its summary call failed */
  Failed = "failed",
  /** Escape, /clear or /resume */
  Cancelled = "cancelled",
  /** A headless or subagent run ended before it was needed */
  RunEnded = "run-ended",
  /** Its checkpoint didn't fit the request after it */
  TooBig = "too-big",
}

/** A checkpoint summary being made beside the conversation's own calls */
export interface CheckpointPreparation {
  /** On its summary calls' trace records, and on its own */
  id: string;
  prepared: PreparedCheckpoint;
  plan: CheckpointPlan;
  controller: AbortController;
  /** The summary; undefined when the call failed or was stopped */
  result: Promise<CompactionSummary | undefined>;
  ready: boolean;
  /**
   * The conversation's requests that went out while it was made. None means
   * the request that needed it was the first after it started: no round of
   * the conversation ran beside it.
   */
  requests: number;
  /**
   * Escape on this signal stops it while it runs: the turn's that runs now,
   * none between messages
   */
  follow: (signal?: AbortSignal) => void;
  /** Stops and forgets it, traced as cancelled (/clear, /resume) */
  cancel: () => void;
}

export interface PrepareRequest {
  state: CheckpointState;
  /**
   * The history of the request just sent, with the step whose tools run now
   * when there is one: the summary request extends the request just sent
   */
  chatHistory: ChatHistoryItem[];
  model: ModelConfig;
  llmApi: BaseLlmApi;
  systemMessage: string;
  tools: ChatCompletionTool[];
  /** The turn's signal: Escape stops the preparation with the turn */
  signal?: AbortSignal;
  /** The run's limits, which must leave room for the call beside its own */
  budget?: AgentLoopBudget;
  /**
   * The user's message the request sends after the history (the TUI's, a
   * headless turn's): a cut may fold everything before it
   */
  followers?: ChatHistoryItem[];
  /**
   * Between messages: the run is over, so no request waits for the summary
   * and a small window prepares one as well
   */
  idle?: boolean;
}

let keepsAcrossTurns = false;

/**
 * The TUI and `cn serve`: a preparation outlives the run that made it, for
 * the next message. Elsewhere a run drops its preparation when it ends.
 */
export function keepPreparationsAcrossTurns(): void {
  keepsAcrossTurns = true;
}

/** Tests only */
export function resetPreparationLifetime(): void {
  keepsAcrossTurns = false;
}

/** What the engine knows of the conversation's preparation */
export function preparationStatus(state: CheckpointState): Preparation {
  if (!state.preparation) {
    return Preparation.None;
  }
  return state.preparation.ready ? Preparation.Ready : Preparation.Running;
}

/**
 * Drops the preparation when the history it summarizes or the request's
 * prefix changed since it started (an undo, an edit, a model or mode
 * switch, a manual /compact)
 */
export function dropStale(
  state: CheckpointState,
  request: Pick<
    PrepareRequest,
    "chatHistory" | "model" | "systemMessage" | "tools"
  >,
): void {
  const preparation = state.preparation;
  if (!preparation) {
    return;
  }
  const sent = historySentToModel(request.chatHistory);
  const key = prefixKey(request.model, request.systemMessage, request.tools);
  if (!isPreparedValid(preparation.prepared, sent, key)) {
    dropPreparation(state, DropReason.Stale);
  }
}

/**
 * Whether the run's limits leave room for a summary call beside its own: at
 * most a request of `tokens`, with the summary's output on top
 */
export function allowsPreparation(
  model: ModelConfig,
  tokens: number,
  budget: AgentLoopBudget | undefined,
): boolean {
  const output = summaryOutputCap(
    summaryBudget(policyFor(model)),
    thinkingBudgetOf(model),
  );
  return (
    budget?.allowsBackgroundCall({
      tokens: tokens + output,
      cost: estimateFinalAnswerCost(model, tokens, output),
    }) ?? true
  );
}

/**
 * Starts preparing a checkpoint when the request is past `prepareAt` (or
 * already over the threshold: it starts now rather than at the commit), none
 * is running for this history, enough of it can be folded, the engine's
 * limits allow a compaction and the run's limits leave room for the call.
 * On a window too small for a head start, only between messages or once the
 * request is past `waitAt`, when the next one can't go out without it.
 * Not awaited: the summary is made while the tools run, or between messages
 * in the TUI and `cn serve`, from the prefix the provider cached moments
 * earlier. While tools run, the history ends with the step that called them:
 * still running, so it is kept, and the output the model read before it can
 * be folded.
 */
export function maybePrepare(request: PrepareRequest): void {
  const { state, model, chatHistory, systemMessage, tools, followers } =
    request;
  if (!isCheckpointMode()) {
    return;
  }
  dropStale(state, request);
  if (state.preparation) {
    return;
  }
  const shape = { model, chatHistory, systemMessage, tools };
  const tokens = requestTokens(state, shape).tokens;
  const canPrepare = allowsPreparation(model, tokens, request.budget);
  const { kind } = decide(state.engine, {
    tokens,
    foldable: foldableNow({ chatHistory, model, state, followers }),
    policy: policyFor(model),
    preparation: Preparation.None,
    canPrepare,
    idle: request.idle,
  });
  if (
    kind === DecisionKind.Prepare ||
    (kind === DecisionKind.Compact && canPrepare)
  ) {
    prepareNow(request);
  }
}

/**
 * Starts the preparation the caller decided on: the cut planned on what the
 * request sends, the summary made in the background
 */
export function prepareNow(request: PrepareRequest): void {
  const { state, model, chatHistory, tools, followers } = request;
  const plan = planCheckpoint({ chatHistory, model, state, tools, followers });
  if (plan) {
    start(request, plan);
  }
}

function start(request: PrepareRequest, plan: CheckpointPlan): void {
  const { state, model, systemMessage, tools } = request;
  const controller = new AbortController();
  let settled = false;
  let unfollow = () => {};
  const follow = (signal?: AbortSignal) => {
    unfollow();
    unfollow = () => {};
    if (signal && !settled) {
      const stop = () => controller.abort();
      signal.addEventListener("abort", stop, { once: true });
      unfollow = () => signal.removeEventListener("abort", stop);
    }
  };
  follow(request.signal);
  // Aborted on exit, as the turn's own calls are
  const unregister = registerAbortController(controller);
  const preparation: CheckpointPreparation = {
    id: randomUUID().slice(0, 8),
    prepared: prepareCheckpoint(
      historySentToModel(request.chatHistory),
      plan.folded.length,
      prefixKey(model, systemMessage, tools),
    ),
    plan,
    controller,
    ready: false,
    requests: 0,
    result: Promise.resolve(undefined),
    follow,
    cancel: () => dropPreparation(state, DropReason.Cancelled),
  };
  preparation.result = summarizeForCompaction({
    input: plan.folded,
    plan,
    model,
    llmApi: request.llmApi,
    next: {
      systemMessage,
      tools,
      followedBy: [...plan.tail, ...(request.followers ?? [])],
    },
    controller,
    budget: request.budget,
    preparation: preparation.id,
    ratio: anchorRatio(state.anchor),
  })
    .then(
      (summary) => {
        preparation.ready = true;
        return summary;
      },
      (error: unknown) => {
        if (state.preparation === preparation) {
          if (controller.signal.aborted) {
            dropPreparation(state, DropReason.Cancelled);
          } else {
            logger.debug("Checkpoint preparation failed", { error });
            // As a failed compaction: no new preparation for a few calls
            state.engine = onFailed(state.engine);
            dropPreparation(state, DropReason.Failed);
          }
        }
        return undefined;
      },
    )
    .finally(() => {
      settled = true;
      unfollow();
      unregister();
    });
  state.preparation = preparation;
  trackPreparation(preparation);
}

/**
 * The preparation to commit for this request: checked against the history
 * and prefix it was made for, then awaited while it still runs (Escape
 * stops the wait and the preparation). Undefined when there is none, or it
 * went stale, failed or was stopped; the caller then decides again without
 * it (a failed one has already paused the engine).
 */
export async function awaitPreparation(
  state: CheckpointState,
  request: {
    chatHistory: ChatHistoryItem[];
    model: ModelConfig;
    systemMessage: string;
    tools: ChatCompletionTool[];
    signal?: AbortSignal;
  },
): Promise<
  | {
      id: string;
      plan: CheckpointPlan;
      summary: CompactionSummary;
      /** It was done before the commit needed it */
      ready: boolean;
      waitedMs: number;
      /** The conversation's requests that went out while it was made */
      requests: number;
    }
  | undefined
> {
  dropStale(state, request);
  const preparation = state.preparation;
  if (!preparation) {
    return undefined;
  }
  const { ready } = preparation;
  const startedAt = Date.now();
  const stop = () => preparation.controller.abort();
  request.signal?.addEventListener("abort", stop, { once: true });
  let summary: CompactionSummary | undefined;
  try {
    summary = await preparation.result;
  } finally {
    request.signal?.removeEventListener("abort", stop);
  }
  // Failed or stopped: it dropped itself
  if (!summary || state.preparation !== preparation) {
    return undefined;
  }
  state.preparation = undefined;
  return {
    id: preparation.id,
    plan: preparation.plan,
    summary,
    ready,
    waitedMs: Date.now() - startedAt,
    requests: preparation.requests,
  };
}

/** Stops and forgets the conversation's preparation, traced as unused */
function dropPreparation(state: CheckpointState, reason: DropReason): void {
  const preparation = state.preparation;
  if (!preparation) {
    return;
  }
  state.preparation = undefined;
  preparation.controller.abort();
  tracePreparationUnused(preparation.id, reason);
}

/** Traces a prepared summary that was never committed, with why */
export function tracePreparationUnused(id: string, reason: DropReason): void {
  if (traceEnabled()) {
    traceEvent(
      "context.compaction",
      {
        trigger: "prepared",
        mode: "checkpoint",
        outcome: "prepared-unused",
        reason,
        preparation: id,
      },
      { ts: Date.now() },
    );
  }
}

/** The calls an agent loop makes for checkpoint compaction */
export interface CheckpointRun {
  /** Undefined in legacy mode, and for a summary call's own loop */
  state?: CheckpointState;
  /** Before each of the run's model calls: ends the pause after a failure */
  nextCall(): void;
  /**
   * A response came back for this request. With tool calls, the hook to
   * call once the step that made them is in the history, before they run:
   * the summary is prepared while they run, from that history (the step
   * still runs, so it is kept, and the output the request carried before it
   * can be folded). With none, the request is kept for a preparation between
   * messages.
   */
  responded(
    request: RequestShape,
    toolCalls: number,
  ): ((history: ChatHistoryItem[]) => void) | undefined;
  /**
   * The run ended. The TUI and cn serve keep the preparation for the next
   * message, and the end of the turn doesn't stop it (the TUI aborts a
   * finished turn's signal). They start one only after a run that ended on
   * a final answer: not after a failed call (its provider would get the
   * summary next), nor from a request a checkpoint replaced since. Any other
   * run drops its own, and returns once its stopped call is recorded, or
   * after a short wait for a provider that ignores the abort: the provider
   * may bill it, and a headless cn exits right after.
   */
  end(): Promise<void>;
}

type RequestShape = Pick<
  PrepareRequest,
  "chatHistory" | "model" | "llmApi" | "systemMessage" | "tools"
>;

export function startCheckpointLoop(input: {
  /** The main session's loop, not a subagent's */
  mainSession: boolean;
  isCompacting: boolean;
  /** The turn's signal: Escape stops a preparation with it */
  signal: AbortSignal;
  budget: AgentLoopBudget;
}): CheckpointRun {
  const state = input.isCompacting
    ? undefined
    : startCheckpointRun(input.mainSession);
  const keeps = input.mainSession && keepsAcrossTurns;
  // One kept from an earlier message: Escape in this run stops it
  state?.preparation?.follow(input.signal);
  let last: RequestShape | undefined;
  return {
    state,
    nextCall: () => countCheckpointCall(state),
    responded: (request, toolCalls) => {
      // A final answer's request: the one to prepare from between messages
      last = toolCalls === 0 ? request : undefined;
      if (!state || toolCalls === 0) {
        return undefined;
      }
      const { signal, budget } = input;
      return (history) =>
        maybePrepare({
          ...request,
          chatHistory: history,
          state,
          signal,
          budget,
        });
    },
    end: async () => {
      if (!state) {
        return;
      }
      if (!keeps) {
        const dropped = state.preparation;
        dropPreparation(state, DropReason.RunEnded);
        if (dropped) {
          await untilRecorded([dropped]);
        }
        return;
      }
      state.preparation?.follow(undefined);
      if (last && !input.signal.aborted) {
        // Between messages: made from the last request, so cached
        maybePrepare({ ...last, state, budget: input.budget, idle: true });
      }
    },
  };
}
