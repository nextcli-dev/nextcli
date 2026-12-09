import { ModelConfig } from "@nextcli/config-yaml";
import {
  decide,
  type Decision,
  DecisionKind,
  DecisionReason,
  onCompacted,
  onFailed,
  TokenSource,
} from "@nextcli/context";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatHistoryItem } from "core/index.js";
import type { ChatCompletionTool } from "openai/resources/chat/completions.mjs";
import React from "react";

import { foldableNow, userFollowers } from "../checkpoint/compact.js";
import { isCheckpointMode } from "../checkpoint/mode.js";
import {
  allowsPreparation,
  awaitPreparation,
  dropStale,
  DropReason,
  preparationStatus,
  prepareNow,
  tracePreparationUnused,
} from "../checkpoint/preparation.js";
import {
  beginCheckpointTurn,
  type CheckpointState,
  policyFor,
  requestTokens,
  sessionCheckpointState,
} from "../checkpoint/state.js";
import {
  compactChatHistory,
  type CompactionResult,
  compactionDoneMessage,
  currentRequestTools,
  currentSystemMessage,
  getAutoCompactMessage,
  isCompactionAborted,
  noInputRoomMessage,
  shouldAutoCompact,
  SummaryTooBigError,
} from "../compaction.js";
import { safeStderr } from "../init.js";
import { traceEnabled, traceEvent } from "../trace/trace.js";
import { formatError } from "../util/formatError.js";
import { logger } from "../util/logger.js";

import type { AgentLoopBudget } from "./agentLoopLimits.js";

interface AutoCompactionCallbacks {
  // For streaming mode
  onSystemMessage?: (message: string) => void;
  onContent?: (content: string) => void;

  // For TUI mode
  setMessages?: React.Dispatch<React.SetStateAction<ChatHistoryItem[]>>;
  setChatHistory?: React.Dispatch<React.SetStateAction<ChatHistoryItem[]>>;
  setCompactionIndex?: React.Dispatch<React.SetStateAction<number | null>>;

  // For headless mode - no callbacks needed, just return values
}

interface AutoCompactionOptions {
  isHeadless?: boolean;
  format?: "json";
  callbacks?: AutoCompactionCallbacks;
  systemMessage?: string;
  tools?: ChatCompletionTool[];
  /** Escape aborts it: the summary call stops and the history stays as it was */
  abortController?: AbortController;
  /** What follows the summary in the next request, which it is sized to fit */
  followedBy?: ChatHistoryItem[];
  /** The run's limits, which a second summary call must fit */
  budget?: AgentLoopBudget;
  /** Checkpoint mode: the run's anchor and engine state; the session's by default */
  checkpoint?: CheckpointState;
  /**
   * Checkpoint mode: compact whatever the count says (the provider rejected
   * the request as too long). The engine's limits still apply.
   */
  force?: boolean;
  /**
   * Runs before a user message (the TUI's send, a headless turn): the
   * message's turn starts here, so its limits reset before this compaction
   * and the run that follows keeps what it records
   */
  beginsTurn?: boolean;
}

/**
 * Notify user about compaction start
 */
function notifyCompactionStart(
  message: string,
  isHeadless: boolean,
  callbacks?: AutoCompactionCallbacks,
) {
  if (isHeadless) return;

  if (callbacks?.onSystemMessage) {
    callbacks.onSystemMessage(message);
  } else if (callbacks?.setMessages) {
    // TUI mode - handled by caller
  }
}

/**
 * Handle successful compaction state updates
 */
function handleCompactionSuccess(
  result: CompactionResult,
  isHeadless: boolean,
  callbacks?: AutoCompactionCallbacks,
) {
  const successMessage = compactionDoneMessage(result, true);

  if (isHeadless) {
    // Headless: report what the summary lost on stderr
    if (result.omittedMessages > 0 || result.shortenedOutputs > 0) {
      safeStderr(`Warning: ${successMessage}\n`);
    }
    return;
  }

  if (callbacks?.onSystemMessage) {
    callbacks.onSystemMessage(successMessage);
  } else if (
    callbacks?.setMessages &&
    callbacks?.setChatHistory &&
    callbacks?.setCompactionIndex
  ) {
    callbacks.setChatHistory(result.compactedHistory);
    callbacks.setCompactionIndex(result.compactionIndex);
    callbacks.setMessages((prev: ChatHistoryItem[]) => [
      ...prev,
      {
        message: {
          role: "system",
          content: successMessage,
        },
        contextItems: [],
      },
    ]);
  }
}

/**
 * Handle compaction error notification
 */
function handleCompactionError(
  error: any,
  isHeadless: boolean,
  callbacks?: AutoCompactionCallbacks,
) {
  const errorMessage = `Auto-compaction error: ${formatError(error)}`;
  logger.error(errorMessage);

  // Headless: report the reason on stderr
  if (isHeadless) {
    safeStderr(`Warning: ${errorMessage}\n`);
    return;
  }

  const warningMessage = `Warning: ${errorMessage}. Continuing without compaction...`;

  if (callbacks?.onSystemMessage) {
    callbacks.onSystemMessage(warningMessage);
  } else if (callbacks?.setMessages) {
    callbacks.setMessages((prev: ChatHistoryItem[]) => [
      ...prev,
      {
        message: {
          role: "system",
          content: warningMessage,
        },
        contextItems: [],
      },
    ]);
  }
}

/**
 * Checkpoint mode's trigger: the provider's count of the next request
 * against the threshold, with the engine's limits (nothing worth folding,
 * three failures a turn, a pause after a failure), and whether a summary is
 * being prepared. A blocked compaction leaves the request to its own fit
 * check.
 */
function checkpointDecision(
  state: CheckpointState,
  request: Parameters<typeof requestTokens>[1],
  options: { foldable: number; force?: boolean; budget?: AgentLoopBudget },
): Decision & {
  tokens: number;
  /**
   * What the step since the last measured request added, as the provider
   * counts: undefined when the count isn't anchored on that request
   */
  step?: number;
} {
  const { foldable, force = false } = options;
  const policy = policyFor(request.model);
  const counted = requestTokens(state, request);
  // A forced compaction counts as over the threshold
  const tokens = force
    ? Math.max(counted.tokens, policy.threshold)
    : counted.tokens;
  const decision = decide(state.engine, {
    tokens,
    foldable,
    policy,
    preparation: preparationStatus(state),
    canPrepare: allowsPreparation(request.model, tokens, options.budget),
    forced: force,
  });
  if (decision.reason === DecisionReason.InvalidPolicy) {
    throw new Error(noInputRoomMessage(policy.outputReserve, policy.window));
  }
  if (decision.kind === DecisionKind.Blocked && traceEnabled()) {
    traceEvent(
      "context.compaction",
      {
        trigger: "auto",
        mode: "checkpoint",
        outcome: "blocked",
        reason: decision.reason,
        tokensBefore: tokens,
        source: counted.source,
        foldable,
      },
      { ts: Date.now() },
    );
  }
  logger.debug("Checkpoint compaction check", {
    tokens,
    source: counted.source,
    foldable,
    threshold: policy.threshold,
    decision: decision.kind,
    reason: decision.reason,
  });
  const step =
    counted.source === TokenSource.Anchored && state.anchor
      ? counted.tokens - state.anchor.promptTokens
      : undefined;
  return { ...decision, tokens, step };
}

type Prepared =
  | (NonNullable<Awaited<ReturnType<typeof awaitPreparation>>> & {
      /** What the step before the commit added, for the trace */
      stepTokens?: number;
    })
  | undefined;

/**
 * Whether checkpoint mode compacts now, with the prepared summary to commit
 * when one is ready and still fits the history. Past the threshold, while
 * the request still fits under `waitAt`, it goes out as it is: a summary
 * still being prepared isn't awaited, and one is started if none runs
 * (below the threshold one waits for the response, which can fold what the
 * model reads now). From `waitAt` on, one still running is awaited (Escape
 * stops the wait, and nothing changes). One that failed (the engine then
 * pauses) or went stale is decided on again without it. The user's message
 * in `followedBy` counts as the newest item; cn's own prompts don't.
 */
async function checkpointGate(
  state: CheckpointState,
  input: {
    chatHistory: ChatHistoryItem[];
    followedBy?: ChatHistoryItem[];
    model: ModelConfig;
    llmApi: BaseLlmApi;
    systemMessage: string;
    tools: ChatCompletionTool[];
    force?: boolean;
    signal?: AbortSignal;
    budget?: AgentLoopBudget;
  },
): Promise<{ compact: boolean; prepared?: Prepared }> {
  const { followedBy, force, signal, budget, llmApi, ...request } = input;
  dropStale(state, request);
  const next = {
    ...request,
    chatHistory: [...request.chatHistory, ...(followedBy ?? [])],
  };
  const followers = userFollowers(followedBy);
  const decideNow = () =>
    checkpointDecision(state, next, {
      foldable: foldableNow({ ...request, state, followers }, force),
      force,
      budget,
    });
  const decision = decideNow();
  let kind = decision.kind;
  if (kind === DecisionKind.Prepare) {
    if (decision.reason === DecisionReason.Over) {
      prepareNow(
        { ...request, state, llmApi, signal, budget, followers },
        decision.tokens,
      );
    }
    return { compact: false };
  }
  if (kind !== DecisionKind.CommitPrepared) {
    return { compact: kind === DecisionKind.Compact };
  }
  const prepared = await awaitPreparation(state, { ...request, signal });
  if (signal?.aborted) {
    return { compact: false };
  }
  if (prepared) {
    // The step that brought the commit, for the trace: one larger than the
    // band from prepareAt to waitAt outruns any preparation
    return {
      compact: true,
      prepared: { ...prepared, stepTokens: decision.step },
    };
  }
  kind = decideNow().kind;
  return { compact: kind === DecisionKind.Compact };
}

/**
 * Unified auto-compaction handler for all modes (streaming, TUI, headless)
 * @param chatHistory Current chat history
 * @param model Model configuration
 * @param llmApi LLM API instance
 * @param options Configuration options for different usage contexts
 * @returns Updated chat history and compaction index, or original if no compaction needed
 */
export async function handleAutoCompaction(
  chatHistory: ChatHistoryItem[],
  model: ModelConfig,
  llmApi: BaseLlmApi,
  options: AutoCompactionOptions = {},
): Promise<{
  chatHistory: ChatHistoryItem[];
  compactionIndex: number | null;
  wasCompacted: boolean;
  /** What didn't fit the summary request, when compacted */
  omittedMessages?: number;
  shortenedOutputs?: number;
  /** A checkpoint: the newest messages it kept verbatim after its summary */
  keptMessages?: number;
  /** Why it didn't compact, when it tried and failed */
  error?: Error;
}> {
  const {
    isHeadless = false,
    callbacks,
    abortController,
    followedBy,
  } = options;

  if (!model || abortController?.signal.aborted) {
    return { chatHistory, compactionIndex: null, wasCompacted: false };
  }
  // The trigger counts the request the summary call fills in: the caller's
  // system prompt and tools, else the current ones. Before a user message
  // (the TUI's send, headless before its first turn) callers pass neither,
  // and history alone would come in under the threshold.
  const systemMessage = options.systemMessage ?? (await currentSystemMessage());
  const tools = options.tools ?? (await currentRequestTools(model));
  const checkpoint = isCheckpointMode()
    ? (options.checkpoint ?? sessionCheckpointState())
    : undefined;
  if (checkpoint && options.beginsTurn) {
    beginCheckpointTurn(checkpoint);
  }
  let prepared: Prepared;
  if (checkpoint) {
    const gate = await checkpointGate(checkpoint, {
      chatHistory,
      followedBy,
      model,
      llmApi,
      systemMessage,
      tools,
      force: options.force,
      signal: abortController?.signal,
      budget: options.budget,
    });
    if (!gate.compact) {
      return { chatHistory, compactionIndex: null, wasCompacted: false };
    }
    prepared = gate.prepared;
  } else if (!shouldAutoCompact({ chatHistory, model, systemMessage, tools })) {
    return { chatHistory, compactionIndex: null, wasCompacted: false };
  }

  logger.info(
    `Auto-compaction triggered${isHeadless ? " in headless mode" : ""}`,
  );

  // Notify about compaction start
  notifyCompactionStart(getAutoCompactMessage(model), isHeadless, callbacks);

  try {
    const compact = (use?: typeof prepared) =>
      compactChatHistory(chatHistory, model, llmApi, {
        callbacks: isHeadless
          ? undefined
          : {
              onStreamContent: callbacks?.onContent,
              onStreamComplete: () => {},
            },
        systemMessage,
        tools,
        followedBy,
        abortController,
        budget: options.budget,
        trigger: use ? "prepared" : "auto",
        checkpoint,
        prepared: use,
      });
    // A prepared summary commits without a model call. One whose checkpoint
    // doesn't fit the next request is dropped for a compaction now.
    let result: Awaited<ReturnType<typeof compact>> | undefined;
    if (prepared) {
      try {
        result = await compact(prepared);
      } catch (error) {
        if (!(error instanceof SummaryTooBigError)) {
          throw error;
        }
        tracePreparationUnused(prepared.id, DropReason.TooBig);
      }
    }
    result ??= await compact();

    if (checkpoint) {
      checkpoint.engine = onCompacted(checkpoint.engine);
    }

    // Callers write the result through the history service once this
    // returns; a subagent's compaction must not reach the main session's file

    // Handle success notification
    handleCompactionSuccess(result, isHeadless, callbacks);

    return {
      chatHistory: result.compactedHistory,
      compactionIndex: result.compactionIndex,
      wasCompacted: true,
      omittedMessages: result.omittedMessages,
      shortenedOutputs: result.shortenedOutputs,
      keptMessages: result.checkpoint?.keptMessages,
    };
  } catch (error: any) {
    // Cancelled by the user: nothing to report, the history is unchanged
    if (isCompactionAborted(error)) {
      logger.info("Auto-compaction cancelled");
      return { chatHistory, compactionIndex: null, wasCompacted: false };
    }
    if (checkpoint) {
      checkpoint.engine = onFailed(checkpoint.engine);
    }
    // Handle error notification
    handleCompactionError(error, isHeadless, callbacks);

    // Continue without compaction on error
    return {
      chatHistory,
      compactionIndex: null,
      wasCompacted: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}
