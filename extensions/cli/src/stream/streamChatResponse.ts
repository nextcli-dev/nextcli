import type { ChatHistoryItem, Reasoning } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatCompletionTool } from "openai/resources.mjs";

import { startCheckpointLoop } from "../checkpoint/preparation.js";
import { fitCounter, recordKeptCall } from "../checkpoint/state.js";
import {
  describeFit,
  fitHistory,
  REQUEST_SAFETY_BUFFER,
} from "../fitHistory.js";
import type { ToolPermissionsSource } from "../permissions/types.js";
import { services } from "../services/index.js";
import { ToolCall } from "../tools/index.js";
import { withTraceChain } from "../trace/trace.js";
import { registerAbortController } from "../util/abortRegistry.js";
import {
  chatCompletionStreamWithBackoff,
  isContextLengthError,
  withExponentialBackoff,
} from "../util/exponentialBackoff.js";
import { logger } from "../util/logger.js";
import {
  countTotalInputTokens,
  estimateOutputTokens,
  historySentToModel,
  validateContextLength,
} from "../util/tokenizer.js";

import type { AgentLoopBudget, LimitWrapUp } from "./agentLoopLimits.js";
import { continueRun, endRun, historyForCall } from "./backgroundReports.js";
import {
  ContextOverflowError,
  retryAfterOverflow,
} from "./contextOverflowError.js";
import { handleContentDisplay, saveFinalAnswer } from "./finalAnswer.js";
import { handleToolCalls } from "./handleToolCalls.js";
import { loopBudget } from "./loopBudget.js";
import { ReasoningAccumulator } from "./reasoning.js";
import { type ChildRun, recordChildResponse } from "./runHistory.js";
import { trackStreamAttempts } from "./streamAttempts.js";
import { processChunk } from "./streamChatResponse.chunk.js";
import {
  handleNormalAutoCompaction,
  handleOverflowCompaction,
  handlePostToolValidation,
  handlePreApiCompaction,
} from "./streamChatResponse.compactionHelpers.js";
import {
  applyTurnLimit,
  compiledRequest,
  finalAnswerMaxTokens,
  recordStreamTelemetry,
  reportsUsage,
  trackFirstTokenTime,
  updateFinalResponse,
  warnUnknownZeroPrice,
} from "./streamChatResponse.helpers.js";
import {
  getCompletionOptions,
  type ProcessStreamingResponseOptions,
  StreamCallbacks,
} from "./streamChatResponse.types.js";
import { settleSummary, type SummaryRequest } from "./summaryResponse.js";
import { type CallEnd, endCall, readCallEnd } from "./turnContinuation.js";
import { turnPrefix } from "./turnPrefix.js";

// Process a single streaming response and return whether we need to continue
// eslint-disable-next-line max-statements
export async function processStreamingResponse(
  options: ProcessStreamingResponseOptions,
): Promise<{
  content: string;
  finalContent: string; // Added field for final content only
  toolCalls: ToolCall[];
  shouldContinue: boolean;
  usage?: any;
  reasoning?: Reasoning;
  /** How the call ended: "length" when it ran out of output tokens */
  finishReason?: string;
  /** The output tokens the provider reported */
  outputTokens?: number;
}> {
  const {
    model,
    llmApi,
    abortController,
    callbacks,
    isHeadless,
    tools,
    systemMessage,
  } = options;

  // Validate context length INCLUDING system message and tools. Checkpoint
  // mode counts as the provider does, as its trigger: by the conversation's
  // anchor.
  const countFit =
    options.checkpoint &&
    fitCounter(options.checkpoint, {
      model,
      chatHistory: options.chatHistory,
      systemMessage,
      tools,
    });
  const validate = (history: ChatHistoryItem[]) =>
    validateContextLength({
      chatHistory: history,
      model,
      safetyBuffer: REQUEST_SAFETY_BUFFER,
      systemMessage,
      tools,
      count: countFit && countFit(history),
    });

  // Too long for the window: fit this request only (the session keeps
  // everything)
  const sent = historySentToModel(options.chatHistory);
  const fitted = options.isCompacting
    ? { history: sent, removed: 0, shortened: 0 }
    : fitHistory(sent, (history) => validate(history).isValid);
  const chatHistory = fitted.history;
  const validation = validate(chatHistory);
  if ((fitted.removed > 0 || fitted.shortened > 0) && validation.isValid) {
    const notice = `Context window full: in this request, ${describeFit(fitted)}. The session keeps them in full.`;
    logger.warn(notice);
    callbacks?.onSystemMessage?.(notice);
  }

  if (!validation.isValid) {
    throw new Error(`Context length validation failed: ${validation.error}`);
  }

  const request = await compiledRequest({ ...options, chatHistory });
  const requestStartTime = Date.now();

  const streamFactory = async (retryAbortSignal: AbortSignal) => {
    logger.debug("Creating chat completion stream", {
      model: model.model,
      messageCount: chatHistory.length,
      toolCount: tools?.length || 0,
    });
    return await chatCompletionStreamWithBackoff(
      llmApi,
      {
        model: model.model,
        messages: request.messages,
        stream: true,
        // OpenAI rejects an empty tools array, so send none at all
        tools: tools?.length ? tools : undefined,
        ...getCompletionOptions(model, { thinkingOff: options.thinkingOff }),
        ...(options.maxTokens !== undefined && {
          max_tokens: options.maxTokens,
        }),
      },
      retryAbortSignal,
    );
  };

  let aiResponse = "";
  let finalContent = "";
  const toolCallsMap = new Map<string, ToolCall>();
  const indexToIdMap = new Map<number, string>(); // Track index to ID mapping
  let firstTokenTime: number | null = null;
  let fullUsage: any = null;
  const reasoning = new ReasoningAccumulator();
  const attempts = trackStreamAttempts({
    requestStartTime,
    model,
    tools,
    ...request.traced,
    abortSignal: abortController.signal,
    // As a finished call without usage is priced: the count the fit used
    estimateInputTokens: () => validation.inputTokens ?? 0,
    summary: options.isCompacting,
    preparation: options.preparation,
    subagent: options.subagent,
    recordUsage: options.recordUsage,
  });

  let callEnd: CallEnd = {};
  try {
    const streamWithBackoff = withExponentialBackoff(
      streamFactory,
      abortController.signal,
      undefined,
      attempts,
    );

    let chunkCount = 0;
    for await (const chunk of streamWithBackoff) {
      chunkCount++;
      callEnd = readCallEnd(callEnd, chunk);

      logger.trace("Received chunk", { chunkCount, chunk });

      // Track token usage if available
      if (reportsUsage(chunk.usage)) {
        fullUsage = chunk.usage; // Capture full usage including cache details
      }

      // Check if we should abort
      if (abortController?.signal.aborted) {
        logger.debug("Stream aborted");
        break;
      }

      // Track first token time
      firstTokenTime = trackFirstTokenTime(
        firstTokenTime,
        chunk,
        { requestStartTime, arrivedAt: attempts.firstTokenAt() },
        model,
        tools,
      );

      const result = processChunk({
        chunk,
        aiResponse,
        toolCallsMap,
        indexToIdMap,
        callbacks,
        isHeadless,
        reasoning,
      });
      aiResponse = result.aiResponse;
      if (!result.shouldContinue) break;
    }

    const cost = recordStreamTelemetry({
      requestStartTime,
      responseEndTime: Date.now(),
      // Used only without a usage chunk: the request as its fit check
      // counted it and the streamed output, so the limits still see the call
      inputTokens: validation.inputTokens ?? 0,
      outputTokens: estimateOutputTokens(model, {
        content: aiResponse,
        reasoning: reasoning.result(),
        toolCalls: toolCallsMap.values(),
      }),
      model,
      tools,
      fullUsage,
      ...attempts.traced(),
      skipLastUsage: options.isCompacting,
      subagent: options.subagent,
      recordUsage: options.recordUsage,
      call: {
        finishReason: callEnd.finishReason,
        ttftMs: firstTokenTime ? firstTokenTime - requestStartTime : undefined,
        contentChars: aiResponse.length,
        reasoningChars: reasoning.chars(),
        toolCalls: [...toolCallsMap.values()].map((call) => call.name),
        aborted: abortController.signal.aborted || undefined,
        preparation: options.preparation,
      },
    });

    // The provider's count of a request the conversation keeps, for the
    // checkpoint trigger, against cn's own estimate: not the count the fit
    // used, which came from the anchor
    recordKeptCall(options, fitted, fullUsage, validation.estimate);

    // Enhance fullUsage with model and cost for saving to session
    if (fullUsage) {
      fullUsage.model = model.model;
      fullUsage.cost_cents = Math.round(cost * 100); // Convert dollars to cents
    }
  } catch (error: any) {
    const aborted =
      error.name === "AbortError" || abortController?.signal.aborted;
    attempts.failed(error, aborted, validation.inputTokens ?? 0);

    if (aborted) {
      logger.debug("Stream aborted by user");
      return {
        content: aiResponse,
        finalContent: aiResponse,
        toolCalls: [],
        shouldContinue: false,
        usage: fullUsage,
        reasoning: reasoning.result(),
      };
    }

    // Handle context length errors with helpful message
    if (isContextLengthError(error)) {
      logger.debug(`Context length exceeded: ${error}`);
      throw new ContextOverflowError(error);
    }

    throw error;
  } finally {
    endCall(callEnd);
  }

  const toolCalls = Array.from(toolCallsMap.values());

  // Validate tool calls have complete arguments
  const validToolCalls = toolCalls.filter((tc) => {
    if (!tc.name) {
      logger.error("Incomplete tool call", {
        id: tc.id,
        name: tc.name,
        hasArguments: !!tc.arguments,
        argumentsStr: tc.argumentsStr,
      });
      return false;
    }
    return true;
  });

  // Always preserve the content - it should be displayed regardless of tool calls
  finalContent = aiResponse;

  return {
    content: aiResponse,
    finalContent: finalContent,
    toolCalls: validToolCalls,
    shouldContinue: validToolCalls.length > 0,
    usage: fullUsage,
    reasoning: reasoning.result(),
    finishReason: callEnd.finishReason,
    outputTokens: callEnd.outputTokens,
  };
}

export { requestTools } from "./turnPrefix.js";

// Main function that handles the conversation loop
// eslint-disable-next-line max-params
async function runAgentLoop(
  chatHistory: ChatHistoryItem[],
  model: ModelConfig,
  llmApi: BaseLlmApi,
  abortController: AbortController,
  callbacks?: StreamCallbacks,
  isCompacting = false,
  /** The permissions this session's tools run with; the main session's by default */
  getPermissions?: ToolPermissionsSource,
  /** A compaction's: the turn's prefix, which it was fit to, and its run */
  summary?: SummaryRequest,
  /** A subagent's run: its own history and system prompt */
  child?: ChildRun,
  /** An ended run whose limits this one goes on with: a wake-up's */
  continues?: AgentLoopBudget,
) {
  logger.debug("streamChatResponse called", {
    model: model.model,
    historyLength: chatHistory.length,
    hasCallbacks: !!callbacks,
  });

  const isHeadless = services.toolPermissions.isHeadless();
  warnUnknownZeroPrice(model, isHeadless, callbacks);

  let fullResponse = "";
  let finalResponse = "";

  const budget = loopBudget(model, () => chatHistory, {
    isCompacting,
    child,
    summary,
    continues,
  });

  // A subagent and a summary request keep their own history; the main
  // session's goes to its history service
  const ownHistory = !!child || isCompacting;
  const run = {
    ownHistory,
    budget,
    signal: abortController.signal,
    askedForAnswer: false,
  };

  // A compaction's summary request carries the turn's prefix
  const prefix = turnPrefix({
    model,
    isHeadless,
    getPermissions,
    given: summary,
    child,
  });

  // Checkpoint compaction: the session's state, or a subagent's own
  const checkpointRun = startCheckpointLoop({
    mainSession: !child,
    isCompacting,
    signal: abortController.signal,
    budget,
  });

  // Aborted on exit, so an interrupted turn never starts another tool (#12701)
  const unregisterAbort = registerAbortController(abortController);
  try {
    while (true) {
      // If ChatHistoryService is available, refresh local chatHistory view
      // with the reports of background subagents that came
      chatHistory = await historyForCall(chatHistory, run);

      // At a limit, the next call is the last one and has no tools. A run
      // already over its turn, token or cost limit throws instead of spending
      // another call; past its --max-time deadline it still makes the final one.
      let wrapUp: LimitWrapUp | undefined;
      ({ wrapUp, chatHistory } = applyTurnLimit(
        budget,
        chatHistory,
        ownHistory,
      ));

      const { systemMessage, tools } = await prefix();
      checkpointRun.nextCall();

      // A compaction below leaves a history that ends with a user turn, or,
      // a checkpoint, with the messages it kept. The list of background
      // subagents that still run comes after either.
      const compaction = {
        model,
        llmApi,
        isCompacting,
        isHeadless,
        callbacks,
        systemMessage,
        tools,
        abortController,
        budget,
        checkpoint: checkpointRun.state,
        ownHistory,
      };

      // Pre-API auto-compaction checkpoint (now includes tools). Not before
      // a run's last call: the limit left room for that call only, and the
      // request for the answer would go into the summary. processStreaming-
      // Response fits a history that is too long.
      if (!wrapUp) {
        chatHistory = (await handlePreApiCompaction(chatHistory, compaction))
          .chatHistory;
      }

      // Get response from LLM
      const respond = (callTools: ChatCompletionTool[], thinkingOff = false) =>
        budget.measure((recordUsage) =>
          processStreamingResponse({
            isHeadless,
            chatHistory,
            model,
            llmApi,
            abortController,
            callbacks,
            tools: callTools,
            systemMessage,
            // The last call may only spend what is left under --max-cost
            maxTokens: wrapUp
              ? finalAnswerMaxTokens(
                  model,
                  budget.costLeft(),
                  countTotalInputTokens({ chatHistory, systemMessage, model }),
                )
              : undefined,
            thinkingOff,
            isCompacting,
            checkpoint: checkpointRun.state,
            preparation: summary?.preparation,
            // A summary of a subagent's history counts as the subagent's
            subagent: child?.call ?? summary?.runBudget?.subagentCall,
            recordUsage,
          }),
        );
      // A run's last call has no tools and no thinking: it is the last call
      // the limits allow, so it must answer. A summary's first call keeps the
      // turn's tools and, unless its budget doesn't fit the output cap, its
      // thinking, so it reads the conversation from the provider's cache.
      // Checkpoint mode: when the provider counts more than the window
      // holds, compact once and send again
      let response = await retryAfterOverflow({
        send: () =>
          respond(wrapUp ? [] : tools, !!wrapUp || !!summary?.thinkingOff),
        retryable: !!checkpointRun.state && !wrapUp,
        compact: async () => {
          const compacted = await handleOverflowCompaction(
            chatHistory,
            compaction,
          );
          chatHistory = compacted.chatHistory;
          return compacted.wasCompacted;
        },
        sendAgain: () => respond(tools, !!summary?.thinkingOff),
        signal: abortController.signal,
        // An empty answer: the turn ends below, as on Escape during a call
        cancelled: {
          content: "",
          finalContent: "",
          toolCalls: [],
          shouldContinue: false,
        },
      });

      if (isCompacting) {
        response = await settleSummary(response, {
          summary,
          budget,
          model,
          chatHistory,
          systemMessage,
          askAgain: () => respond([], true),
          signal: abortController.signal,
        });
      }
      const { content, toolCalls, shouldContinue, usage, reasoning } =
        recordChildResponse(response, child, chatHistory);

      if (abortController?.signal.aborted) {
        return finalResponse || content || fullResponse;
      }

      // A compaction only writes the summary: tool calls in it are dropped,
      // never run. When they ran, the summarizer went on reviewing in a
      // nested loop that --max-turns and --max-cost never saw (AI review run
      // 43308492603).
      if (isCompacting) {
        // A summary is stored by compactChatHistory's caller, after it passes
        // the next-request check; storing it here would write before that
        handleContentDisplay(content, callbacks, isHeadless);
        return content;
      }
      // A run's last call only writes the answer: its tool calls are dropped
      if (wrapUp) {
        await saveFinalAnswer({
          chatHistory,
          content,
          callbacks,
          isHeadless,
          usage,
          reasoning,
          signal: abortController.signal,
          ownHistory,
        });
        return content || finalResponse || fullResponse;
      }

      fullResponse += content;

      // Update final response based on mode
      finalResponse = updateFinalResponse(
        content,
        shouldContinue,
        isHeadless,
        finalResponse,
      );

      // Handle content display
      handleContentDisplay(content, callbacks, isHeadless);

      // Handle tool calls and check for early return. This updates history via ChatHistoryService.
      const shouldReturn = await handleToolCalls({
        toolCalls,
        chatHistory,
        content,
        callbacks,
        isHeadless,
        usage,
        reasoning,
        signal: abortController.signal,
        getPermissions,
        // Checkpoint mode: the summary is prepared while the tools run
        onStepAdded: checkpointRun.responded(
          { chatHistory, model, llmApi, systemMessage, tools },
          toolCalls.length,
        ),
        ownHistory,
        budget,
      });

      if (shouldReturn || abortController.signal.aborted) {
        return finalResponse || content || fullResponse;
      }

      // After tool execution, validate that we haven't exceeded context limit
      chatHistory = (
        await handlePostToolValidation(toolCalls, chatHistory, compaction)
      ).chatHistory;

      // Normal auto-compaction check at 80% threshold
      chatHistory = (
        await handleNormalAutoCompaction(
          chatHistory,
          shouldContinue,
          compaction,
        )
      ).chatHistory;

      // Stop unless tools ran, a background subagent has yet to report or a
      // missing answer is asked for. A subagent's answer is its report: the
      // main session waits for it.
      const next = await continueRun(
        run,
        { shouldContinue, content, chatHistory },
        !!child,
      );
      chatHistory = next.chatHistory;
      if (!next.continue) {
        break;
      }
    }

    logger.debug("streamChatResponse complete", {
      totalResponseLength: fullResponse.length,
      totalMessages: chatHistory.length,
    });

    // For headless mode, we return only the final response
    // Otherwise, return the full response
    return isHeadless ? finalResponse : fullResponse;
  } finally {
    await endRun(chatHistory, run);
    await checkpointRun.end().finally(unregisterAbort);
  }
}

/** The conversation loop. A subagent's calls are their own trace chain. */
export const streamChatResponse = withTraceChain(
  runAgentLoop,
  (...args) => args[5] === true,
  (...args) => args[7]?.preparation !== undefined,
);
