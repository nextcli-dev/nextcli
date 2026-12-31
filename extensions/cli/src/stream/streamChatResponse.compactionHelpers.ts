import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatCompletionTool } from "openai/resources/chat/completions.mjs";

import { isCheckpointMode } from "../checkpoint/mode.js";
import type { CheckpointState } from "../checkpoint/state.js";
import { updateSessionHistory } from "../session.js";
import { ToolCall } from "../tools/index.js";
import { logger } from "../util/logger.js";
import { validateContextLength } from "../util/tokenizer.js";

import type { AgentLoopBudget } from "./agentLoopLimits.js";
import { stillRunningMessage } from "./backgroundReports.js";
import { sessionHistory } from "./runHistory.js";
import { handleAutoCompaction } from "./streamChatResponse.autoCompaction.js";
import { addUserMessage } from "./streamChatResponse.helpers.js";
import { StreamCallbacks } from "./streamChatResponse.types.js";
import {
  COMPACTION_NEXT_PROMPT,
  resumeAfterCompaction,
} from "./turnContinuation.js";

export interface CompactionHelperOptions {
  model: ModelConfig;
  llmApi: BaseLlmApi;
  isCompacting: boolean;
  isHeadless: boolean;
  callbacks?: StreamCallbacks;
  systemMessage: string;
  tools?: ChatCompletionTool[];
  /** The turn's controller: Escape stops a compaction as well as the turn */
  abortController?: AbortController;
  /** The run's limits, which a second summary call must fit */
  budget?: AgentLoopBudget;
  /** Checkpoint mode: the run's anchor and engine state */
  checkpoint?: CheckpointState;
  /** The run keeps its own history: a subagent's */
  ownHistory?: boolean;
}

/**
 * What follows the summary in the next request: the user turn that
 * commitCompacted appends after a summary of everything, and its list of the
 * background subagents that still run. A checkpoint gets only the list, so
 * sizing it for both leaves a little room. Not built with
 * resumeAfterCompaction, which writes to the history service. Built when
 * used: in the bundle this module can load before the prompt is defined,
 * and a module-level copy then had no text, so it passed for the user's
 * message.
 */
const nextAfterSummary = (ownHistory: boolean | undefined): ChatHistoryItem[] =>
  [COMPACTION_NEXT_PROMPT, ownHistory ? undefined : stillRunningMessage()]
    .filter((content) => content !== undefined)
    .map((content) => ({
      message: { role: "user", content },
      contextItems: [],
    }));

/**
 * Makes a compacted history the conversation: writes it to the history
 * service when there is one, then, after a summary of everything, adds the
 * user turn the next call answers. A checkpoint that kept the newest
 * messages verbatim needs none: the model goes on from them. After either,
 * the main session gets a list of the background subagents that still run.
 * The notices the compaction added to the service (starting, done), the
 * system items past `noticesFrom`, follow the summary; requests leave them
 * out. Earlier notices go with the turns the summary replaced.
 */
function commitCompacted(
  compacted: ChatHistoryItem[],
  noticesFrom: number,
  /** How many of the newest messages a checkpoint kept after its summary */
  keptMessages: number | undefined,
  ownHistory: boolean | undefined,
): ChatHistoryItem[] {
  const chatHistorySvc = sessionHistory(ownHistory);
  let base = compacted;
  if (chatHistorySvc) {
    // A headless run saves the session only at the end of a turn, so the
    // messages a compaction folds mid-turn would never reach the transcript
    // the recall tools read. Save them first; the fold then follows them.
    if (chatHistorySvc.isRemoteMode()) {
      updateSessionHistory(chatHistorySvc.getHistory());
    }
    const notices = chatHistorySvc
      .getHistory()
      .slice(noticesFrom)
      .filter((item) => item.message.role === "system");
    chatHistorySvc.setHistory([...compacted, ...notices]);
    base = chatHistorySvc.getHistory();
  }
  const resumed = keptMessages ? base : resumeAfterCompaction(base, ownHistory);
  // The calls that started them may be in the summary only
  const running = ownHistory ? undefined : stillRunningMessage();
  return running ? addUserMessage([...resumed], running) : resumed;
}

/** Where the notices a compaction is about to add will start */
function historyLength(ownHistory: boolean | undefined): number {
  return sessionHistory(ownHistory)?.getHistory().length ?? 0;
}

/**
 * Handle pre-API auto-compaction if needed
 */
export async function handlePreApiCompaction(
  chatHistory: ChatHistoryItem[],
  options: CompactionHelperOptions,
): Promise<{ chatHistory: ChatHistoryItem[]; wasCompacted: boolean }> {
  const {
    model,
    llmApi,
    isCompacting,
    isHeadless,
    callbacks,
    systemMessage,
    tools,
    abortController,
    budget,
  } = options;

  if (isCompacting) {
    return { chatHistory, wasCompacted: false };
  }

  const noticesFrom = historyLength(options.ownHistory);
  const {
    wasCompacted,
    chatHistory: preCompactHistory,
    keptMessages,
  } = await handleAutoCompaction(chatHistory, model, llmApi, {
    isHeadless,
    callbacks: {
      onSystemMessage: callbacks?.onSystemMessage,
      onContent: callbacks?.onContent,
    },
    systemMessage,
    tools,
    abortController,
    budget,
    followedBy: nextAfterSummary(options.ownHistory),
    checkpoint: options.checkpoint,
  });

  if (wasCompacted) {
    logger.debug("Pre-API compaction occurred, updating chat history");
    return {
      chatHistory: commitCompacted(
        preCompactHistory,
        noticesFrom,
        keptMessages,
        options.ownHistory,
      ),
      wasCompacted: true,
    };
  }

  return { chatHistory, wasCompacted: false };
}

/**
 * Validate and handle context overflow after tool execution
 */
export async function handlePostToolValidation(
  toolCalls: ToolCall[],
  chatHistory: ChatHistoryItem[],
  options: CompactionHelperOptions,
): Promise<{ chatHistory: ChatHistoryItem[]; wasCompacted: boolean }> {
  const {
    model,
    llmApi,
    isCompacting,
    isHeadless,
    callbacks,
    systemMessage,
    tools,
    abortController,
    budget,
  } = options;

  // Never compact inside a compaction. Checkpoint mode counts the provider's
  // tokens in the normal check that follows, which compacts well before the
  // window is full.
  if (isCompacting || toolCalls.length === 0 || isCheckpointMode()) {
    return { chatHistory, wasCompacted: false };
  }

  // Get updated history after tool execution
  const chatHistorySvc = sessionHistory(options.ownHistory);
  if (chatHistorySvc) {
    chatHistory = chatHistorySvc.getHistory();
  }

  const SAFETY_BUFFER = 100;
  const postToolValidation = validateContextLength({
    chatHistory,
    model,
    safetyBuffer: SAFETY_BUFFER,
    systemMessage,
    tools,
  });

  // If tool results pushed us over limit, force compaction regardless of threshold
  if (!postToolValidation.isValid) {
    logger.warn("Tool execution caused context overflow, forcing compaction", {
      inputTokens: postToolValidation.inputTokens,
      contextLimit: postToolValidation.contextLimit,
    });

    // Force compaction (compaction now accounts for system message during pruning)
    const noticesFrom = historyLength(options.ownHistory);
    const {
      wasCompacted,
      chatHistory: compactedHistory,
      error,
      keptMessages,
    } = await handleAutoCompaction(chatHistory, model, llmApi, {
      isHeadless,
      callbacks: {
        onSystemMessage: callbacks?.onSystemMessage,
        onContent: callbacks?.onContent,
      },
      systemMessage,
      tools,
      abortController,
      budget,
      followedBy: nextAfterSummary(options.ownHistory),
      checkpoint: options.checkpoint,
    });

    // Escape during the compaction: the turn stops, nothing to fix
    if (!wasCompacted && abortController?.signal.aborted) {
      return { chatHistory, wasCompacted: false };
    }

    if (!wasCompacted) {
      // Nothing was written, so the run can be resumed
      logger.error("Failed to compact history after tool execution overflow");
      throw new Error(
        `Context limit exceeded and compaction failed: ${error?.message ?? "no summary"}`,
      );
    }

    // compactChatHistory already checked that this request fits
    logger.info("Compacted after tool overflow");
    return {
      chatHistory: commitCompacted(
        compactedHistory,
        noticesFrom,
        keptMessages,
        options.ownHistory,
      ),
      wasCompacted: true,
    };
  }

  return { chatHistory, wasCompacted: false };
}

/**
 * Handle normal auto-compaction check at 80% threshold
 */
export async function handleNormalAutoCompaction(
  chatHistory: ChatHistoryItem[],
  shouldContinue: boolean,
  options: CompactionHelperOptions,
): Promise<{ chatHistory: ChatHistoryItem[]; wasCompacted: boolean }> {
  const {
    model,
    llmApi,
    isCompacting,
    isHeadless,
    callbacks,
    systemMessage,
    tools,
    abortController,
    budget,
  } = options;

  // Never compact inside a compaction
  if (isCompacting || !shouldContinue) {
    return { chatHistory, wasCompacted: false };
  }

  const chatHistorySvc = sessionHistory(options.ownHistory);
  if (chatHistorySvc) {
    chatHistory = chatHistorySvc.getHistory();
  }

  const noticesFrom = historyLength(options.ownHistory);
  const {
    wasCompacted,
    chatHistory: updatedChatHistory,
    keptMessages,
  } = await handleAutoCompaction(chatHistory, model, llmApi, {
    isHeadless,
    callbacks: {
      onSystemMessage: callbacks?.onSystemMessage,
      onContent: callbacks?.onContent,
    },
    systemMessage,
    tools,
    abortController,
    budget,
    followedBy: nextAfterSummary(options.ownHistory),
    checkpoint: options.checkpoint,
  });

  if (wasCompacted) {
    return {
      chatHistory: commitCompacted(
        updatedChatHistory,
        noticesFrom,
        keptMessages,
        options.ownHistory,
      ),
      wasCompacted: true,
    };
  }

  return { chatHistory, wasCompacted: false };
}

/**
 * Checkpoint mode, after the provider rejected a request as too long: the
 * count said it fit, so compact now whatever it says (the engine's per-turn
 * limits still apply). The caller sends the request once more.
 */
export async function handleOverflowCompaction(
  chatHistory: ChatHistoryItem[],
  options: CompactionHelperOptions,
): Promise<{ chatHistory: ChatHistoryItem[]; wasCompacted: boolean }> {
  if (options.isCompacting) {
    return { chatHistory, wasCompacted: false };
  }
  const noticesFrom = historyLength(options.ownHistory);
  const {
    wasCompacted,
    chatHistory: compacted,
    keptMessages,
  } = await handleAutoCompaction(
    sessionHistory(options.ownHistory)?.getHistory() ?? chatHistory,
    options.model,
    options.llmApi,
    {
      isHeadless: options.isHeadless,
      callbacks: {
        onSystemMessage: options.callbacks?.onSystemMessage,
        onContent: options.callbacks?.onContent,
      },
      systemMessage: options.systemMessage,
      tools: options.tools,
      abortController: options.abortController,
      budget: options.budget,
      checkpoint: options.checkpoint,
      force: true,
    },
  );
  return wasCompacted
    ? {
        chatHistory: commitCompacted(
          compacted,
          noticesFrom,
          keptMessages,
          options.ownHistory,
        ),
        wasCompacted,
      }
    : { chatHistory, wasCompacted: false };
}
