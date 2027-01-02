import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import {
  anchorRatio,
  compactionPolicy,
  type ThresholdStep,
} from "@nextcli/context";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import { ChatCompletionTool } from "openai/resources.mjs";

import { withLeastAnswerRoom } from "./checkpoint/answerRoom.js";
import {
  type CheckpointPlan,
  checkpointItem,
  planAtCommit,
  planCheckpoint,
  userFollowers,
} from "./checkpoint/compact.js";
import { compactionMode, isCheckpointMode } from "./checkpoint/mode.js";
import {
  type CheckpointState,
  sessionCheckpointState,
} from "./checkpoint/state.js";
import {
  type CompactionSummary,
  type NextRequest,
  summarizeForCompaction,
} from "./compactionRequest.js";
import {
  describeFit,
  REQUEST_SAFETY_BUFFER,
  withShortestOutputs,
} from "./fitHistory.js";
import type { AgentLoopBudget } from "./stream/agentLoopLimits.js";
import { requestTools } from "./stream/streamChatResponse.js";
import { traceEnabled, traceEvent } from "./trace/trace.js";
import { logger } from "./util/logger.js";
import {
  countChatHistoryTokens,
  countText,
  countToolDefinitionTokens,
  countTotalInputTokens,
  getModelContextLimit,
  getModelMaxTokens,
  historySentToModel,
  validateContextLength,
} from "./util/tokenizer.js";

export interface CompactionResult {
  compactedHistory: ChatHistoryItem[];
  compactionIndex: number;
  compactionContent: string;
  /** Earlier messages the summary request had no room for; not in the summary */
  omittedMessages: number;
  /** Tool outputs cut to their start, or left out, in the summary request */
  shortenedOutputs: number;
  /** Checkpoint mode: what the summary folded and what stayed verbatim */
  checkpoint?: { foldedMessages: number; keptMessages: number };
}

export interface CompactionCallbacks {
  onStreamContent?: (content: string) => void;
  onStreamComplete?: () => void;
  onError?: (error: Error) => void;
}

export interface CompactionOptions {
  callbacks?: CompactionCallbacks;
  abortController?: AbortController;
  /** The system prompt the summary request goes with; the current one by default */
  systemMessage?: string;
  /** The next request's tools; a normal request's by default */
  tools?: ChatCompletionTool[];
  /**
   * What follows the summary in the next request: the continue prompt in the
   * agent loop, or the person's message before a TUI send. None by default.
   */
  followedBy?: ChatHistoryItem[];
  /** What started it, for the trace; the /compact command by default */
  trigger?: "auto" | "manual" | "prepared";
  /**
   * The limits of the run that compacts, which a second summary call must
   * fit. The compaction's own by default (the /compact command).
   */
  budget?: AgentLoopBudget;
  /** Checkpoint mode: the conversation's anchor; the session's by default */
  checkpoint?: CheckpointState;
  /**
   * A checkpoint summary prepared in the background, committed now without
   * a model call: its id, cut and summary, whether it was done before the
   * commit needed it, how long the commit waited, and how many of the
   * conversation's requests went out while it was made
   */
  prepared?: {
    id: string;
    plan: CheckpointPlan;
    summary: CompactionSummary;
    ready: boolean;
    waitedMs: number;
    requests: number;
  };
}

/** A summary that, with what follows it, doesn't fit the request after it */
export class SummaryTooBigError extends Error {}

/** The system prompt for the current mode */
export async function currentSystemMessage(): Promise<string> {
  // Imported here: services import this module
  const { services } = await import("./services/index.js");
  return services.systemMessage.getSystemMessage(
    services.toolPermissions.getState().currentMode,
  );
}

/** The tools a normal request would carry now */
export async function currentRequestTools(
  model: ModelConfig,
): Promise<ChatCompletionTool[]> {
  const { services } = await import("./services/index.js");
  return requestTools(model, services.toolPermissions.isHeadless());
}

/**
 * Compacts a chat history into a summarized form
 * @param chatHistory The current chat history to compact
 * @param model The model configuration
 * @param llmApi The LLM API instance
 * @param options Callbacks, the abort controller, and the request after the summary
 * @returns The compacted history with compaction index
 */
export async function compactChatHistory(
  chatHistory: ChatHistoryItem[],
  model: ModelConfig,
  llmApi: BaseLlmApi,
  options?: CompactionOptions,
): Promise<CompactionResult> {
  const { callbacks, abortController } = options || {};
  const systemMessage =
    options?.systemMessage ?? (await currentSystemMessage());
  const next: NextRequest = {
    systemMessage,
    tools: options?.tools ?? (await currentRequestTools(model)),
    followedBy: options?.followedBy ?? [],
  };
  // NEXTCLI_TRACE: one context.compaction event per attempt, counts only. The
  // before and after counts are cn's estimates; a prepared commit adds how
  // many of the conversation's requests went out while it was made.
  const startedAt = Date.now();
  const tokensBefore = traceEnabled()
    ? countTotalInputTokens({
        chatHistory,
        systemMessage: next.systemMessage,
        tools: next.tools,
        model,
      })
    : undefined;
  const traceCompaction = (
    outcome: "compacted" | "failed" | "cancelled",
    result?: CompactionResult,
  ) => {
    if (tokensBefore === undefined) {
      return;
    }
    traceEvent(
      "context.compaction",
      {
        trigger: options?.trigger ?? "manual",
        mode: compactionMode(),
        outcome,
        tokensBefore,
        ...(result && {
          tokensAfter: countTotalInputTokens({
            chatHistory: result.compactedHistory,
            systemMessage: next.systemMessage,
            tools: next.tools,
            model,
          }),
          omittedMessages: result.omittedMessages,
          shortenedOutputs: result.shortenedOutputs,
          ...result.checkpoint,
        }),
        ...(options?.prepared && {
          preparation: options.prepared.id,
          ready: options.prepared.ready,
          waitedMs: options.prepared.waitedMs,
          requestsWhilePreparing: options.prepared.requests,
        }),
      },
      { ts: startedAt, dur: Date.now() - startedAt },
    );
  };
  const { prepared } = options ?? {};
  try {
    // Checkpoint mode summarizes the older part and keeps the newest messages
    // verbatim; with nothing older to fold it summarizes everything, as
    // legacy. A summary prepared earlier keeps everything after its cut,
    // which grew since, and its facts read that.
    const state = isCheckpointMode()
      ? (options?.checkpoint ?? sessionCheckpointState())
      : undefined;
    // Checkpoint mode sizes the summary request and checks the next one as
    // the provider counts them, by the conversation's anchor
    const ratio = state ? anchorRatio(state.anchor) : 1;
    const plan = prepared
      ? planAtCommit(prepared.plan, chatHistory, model)
      : state
        ? planCheckpoint({
            chatHistory,
            model,
            state,
            tools: next.tools,
            followers: userFollowers(next.followedBy),
          })
        : undefined;
    const summary =
      prepared?.summary ??
      (await summarizeForCompaction({
        input: plan ? plan.folded : historySentToModel(chatHistory),
        plan,
        model,
        llmApi,
        // What follows the summary in the next request: the kept messages,
        // then the caller's
        next: plan
          ? { ...next, followedBy: [...plan.tail, ...next.followedBy] }
          : next,
        controller: abortController ?? new AbortController(),
        callbacks,
        budget: options?.budget,
        ratio,
      }));
    const compactionContent = summary.content;

    // The system prompt isn't part of the history (role:"system" items are
    // TUI notices), so the summary is the whole compacted history, or, for a
    // checkpoint, its first item
    const compactionMessage: ChatHistoryItem = plan
      ? checkpointItem(plan, compactionContent)
      : {
          message: {
            role: "assistant",
            content: compactionContent,
          },
          contextItems: [],
          conversationSummary: compactionContent,
        };
    const compactedHistory = plan
      ? [compactionMessage, ...plan.tail]
      : [compactionMessage];

    // Catches a provider that ignores max_tokens, or estimate drift. Callers
    // write only what this returns.
    const tooLong = nextRequestError(compactionMessage, {
      next,
      model,
      ratio,
      tail: plan?.tail,
    });
    if (tooLong) {
      throw new SummaryTooBigError(
        `The summary (${countChatHistoryTokens([compactionMessage], model).toLocaleString()} tokens) doesn't fit the request after it (${tooLong}), so the conversation was left as it is.`,
      );
    }

    const result: CompactionResult = {
      compactedHistory,
      compactionContent,
      compactionIndex: 0,
      omittedMessages: summary.removed,
      shortenedOutputs: summary.shortened,
      ...(plan && {
        checkpoint: {
          foldedMessages: plan.folded.length,
          keptMessages: plan.tail.length,
        },
      }),
    };
    traceCompaction("compacted", result);
    return result;
  } catch (error) {
    // A prepared summary too big to commit isn't a failed compaction: the
    // caller traces it as unused and compacts now
    if (!(prepared && error instanceof SummaryTooBigError)) {
      reportFailure(error, traceCompaction, callbacks);
    }
    throw error;
  }
}

/**
 * Why the request after a compaction can't go out with this summary;
 * undefined when it can. A checkpoint whose kept messages (`tail`) fill the
 * window still can when that request gives up answer room for them, or cuts
 * their tool outputs.
 */
function nextRequestError(
  summary: ChatHistoryItem,
  request: {
    next: NextRequest;
    model: ModelConfig;
    /** How much the provider counts above cn's estimate */
    ratio: number;
    tail?: ChatHistoryItem[];
  },
): string | undefined {
  const { next, model, ratio, tail } = request;
  const check = (kept: ChatHistoryItem[], answering: ModelConfig) =>
    validateContextLength({
      chatHistory: [summary, ...kept, ...next.followedBy],
      model: answering,
      systemMessage: next.systemMessage,
      tools: next.tools,
      safetyBuffer: REQUEST_SAFETY_BUFFER,
      // A new history: the estimate scaled as the provider counts
      count: (estimate) => Math.ceil(estimate * ratio),
    });
  const { isValid, error } = check(tail ?? [], model);
  const fits =
    isValid ||
    (tail &&
      (check(tail, withLeastAnswerRoom(model)).isValid ||
        check(withShortestOutputs(tail), model).isValid));
  return fits ? undefined : error;
}

/** Traces a compaction that didn't commit, and reports it unless cancelled */
function reportFailure(
  error: unknown,
  trace: (outcome: "failed" | "cancelled") => void,
  callbacks?: CompactionCallbacks,
): void {
  const cancelled = isCompactionAborted(error);
  trace(cancelled ? "cancelled" : "failed");
  if (!cancelled) {
    logger.error("Compaction failed", error);
    callbacks?.onError?.(error as Error);
  }
}

/**
 * Finds the compaction index in a chat history
 * @param chatHistory The chat history to search
 * @returns The index of the compaction message, or null if not found
 */
export function findCompactionIndex(
  chatHistory: ChatHistoryItem[],
): number | null {
  const compactedIndex = chatHistory.findIndex(
    (item) => item.conversationSummary !== undefined,
  );
  return compactedIndex === -1 ? null : compactedIndex;
}

/**
 * The notice for a finished compaction, with what didn't fit the summary
 * request (it is in neither the summary nor the session)
 */
export function compactionDoneMessage(
  result: Pick<
    CompactionResult,
    "omittedMessages" | "shortenedOutputs" | "checkpoint"
  >,
  auto = false,
): string {
  const { checkpoint } = result;
  const plural = (n: number, word: string) =>
    `${n} ${word}${n === 1 ? "" : "s"}`;
  const done = checkpoint
    ? `Checkpoint: ${plural(checkpoint.foldedMessages, "earlier message")} summarized, the last ${plural(checkpoint.keptMessages, "message")} kept as they were.`
    : `Chat history ${auto ? "auto-" : ""}compacted successfully.`;
  const lost = describeFit({
    removed: result.omittedMessages,
    shortened: result.shortenedOutputs,
  });
  return lost
    ? `${done} To fit the summary request, ${lost}. What was cut isn't in the summary.`
    : done;
}

/** Whether an error is a compaction the user cancelled */
export function isCompactionAborted(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * Gets the history to send to the LLM, taking compaction into account
 * @param fullHistory The complete chat history
 * @param compactionIndex The index of the compaction message, if any
 * @returns The history to send to the LLM
 */
export function getHistoryForLLM(
  fullHistory: ChatHistoryItem[],
  compactionIndex: number | null,
): ChatHistoryItem[] {
  if (compactionIndex === null || compactionIndex >= fullHistory.length) {
    return fullHistory;
  }
  return fullHistory.slice(compactionIndex);
}

/**
 * Parameters for auto-compaction check
 */
export interface AutoCompactParams {
  chatHistory: ChatHistoryItem[];
  model: ModelConfig;
  systemMessage?: string;
  tools?: ChatCompletionTool[];
}

/**
 * Get a descriptive message for auto-compaction that shows the context limit
 * @param model The model configuration
 * @returns A descriptive message explaining why compaction is needed
 */
export function getAutoCompactMessage(model: ModelConfig): string {
  const limit = getModelContextLimit(model);
  return `Approaching context limit (${(limit / 1000).toFixed(0)}K tokens). Auto-compacting chat history...`;
}

/** The status bar turns amber at this share of the threshold */
const WARN_RATIO = 0.8;

/**
 * The auto-compaction threshold, from the shared `compactionPolicy`. The UI
 * reads this; it does not throw. `shouldAutoCompact` still throws when the
 * threshold is not positive.
 */
export function autoCompactThreshold(model: ModelConfig): {
  contextLimit: number;
  maxTokens: number;
  compactionBuffer: number;
  compactionThreshold: number;
  /** Where the status bar turns amber */
  warnAt: number;
  steps: ThresholdStep[];
} {
  const policy = compactionPolicy({
    window: getModelContextLimit(model),
    outputReserve: getModelMaxTokens(model),
  });
  return {
    contextLimit: policy.window,
    maxTokens: policy.outputReserve,
    compactionBuffer: policy.buffer,
    compactionThreshold: policy.threshold,
    warnAt: Math.ceil(WARN_RATIO * policy.threshold),
    steps: policy.steps,
  };
}

/** The error for an output reserve that leaves the window no room for input */
export function noInputRoomMessage(
  maxTokens: number,
  contextLimit: number,
): string {
  return `max_tokens (${maxTokens}) leaves no room for input in a ${contextLimit}-token context window. Lower maxTokens or raise contextLength in your configuration.`;
}

/**
 * Check if the chat history exceeds the auto-compact threshold.
 * Accounts for system message and tool definitions in the calculation.
 * @param params Object containing chatHistory, model, optional systemMessage, and optional tools
 * @returns Whether auto-compacting should be triggered
 */
export function shouldAutoCompact(params: AutoCompactParams): boolean {
  const { chatHistory, model, systemMessage, tools } = params;

  const inputTokens = countTotalInputTokens({
    chatHistory,
    systemMessage,
    tools,
    model,
  });
  const { contextLimit, maxTokens, compactionBuffer, compactionThreshold } =
    autoCompactThreshold(model);

  if (compactionThreshold <= 0) {
    throw new Error(noInputRoomMessage(maxTokens, contextLimit));
  }

  const toolTokens = tools ? countToolDefinitionTokens(tools) : 0;
  const systemTokens = systemMessage ? countText(systemMessage) : 0;
  const shouldCompact = inputTokens >= compactionThreshold;

  logger.debug("Context usage check", {
    inputTokens,
    historyTokens: countChatHistoryTokens(chatHistory, model),
    systemTokens,
    toolTokens,
    contextLimit,
    maxTokens,
    reservedForOutput: maxTokens,
    compactionBuffer,
    compactionThreshold,
    shouldCompact,
  });

  return shouldCompact;
}
