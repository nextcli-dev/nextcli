import type {
  ChatHistoryItem,
  Reasoning,
  ToolCallState,
  ToolStatus,
} from "core/index.js";
import { generateOpenAIToolCallId } from "core/tools/systemMessageTools/systemToolUtils.js";
import { stripImages } from "core/util/messageContent.js";
import { createHistoryItem } from "core/util/messageConversion.js";

import { isToolOffered } from "src/permissions/permissionChecker.js";

import type { ToolPermissionsSource } from "../permissions/types.js";
import { services } from "../services/index.js";
import {
  convertToolToChatCompletionTool,
  getAllAvailableTools,
  ToolCall,
} from "../tools/index.js";
import { logger } from "../util/logger.js";

import { getAgentLoopLimits, toolCallFingerprint } from "./agentLoopLimits.js";
import {
  capToolResult,
  executeStreamedToolCalls,
  preprocessStreamedToolCalls,
  readSessionPermissions,
  type ToolResultWithStatus,
} from "./streamChatResponse.helpers.js";
import { StreamCallbacks } from "./streamChatResponse.types.js";
import { endsAtRefusal } from "./turnContinuation.js";

interface HandleToolCallsOptions {
  toolCalls: ToolCall[];
  chatHistory: ChatHistoryItem[];
  content: string;
  callbacks: StreamCallbacks | undefined;
  isHeadless: boolean;
  usage?: any;
  /** The model's reasoning for this response, kept so it can be sent back */
  reasoning?: Reasoning;
  /** Aborted when the turn is interrupted; remaining tools are not run */
  signal?: AbortSignal;
  /** The permissions tool calls are checked against; the session's by default */
  getPermissions?: ToolPermissionsSource;
  /**
   * The step with the tool calls is in the history, its tools not run yet:
   * the history as the next request will start
   */
  onStepAdded?: (history: ChatHistoryItem[]) => void;
}

function hasReasoning(reasoning: Reasoning | undefined): boolean {
  return !!reasoning?.text || !!reasoning?.details?.length;
}

function parseToolArguments(args: string | undefined): unknown {
  try {
    return JSON.parse(args || "{}");
  } catch {
    return args;
  }
}

/** Tool calls already in history, oldest first */
function getPriorToolCalls(
  history: ChatHistoryItem[],
): { id: string; fingerprint: string }[] {
  const calls: { id: string; fingerprint: string }[] = [];
  for (const item of history) {
    if (item.message.role !== "assistant") continue;
    for (const tc of item.message.toolCalls ?? []) {
      if (!tc.id) continue;
      calls.push({
        id: tc.id,
        fingerprint: toolCallFingerprint(
          tc.function?.name ?? "",
          parseToolArguments(tc.function?.arguments),
        ),
      });
    }
  }
  return calls;
}

/**
 * Providers sometimes reuse a tool call id within or across turns (#12626).
 * Both OpenAI and Anthropic reject a history with duplicate ids, so give
 * colliding calls a fresh id before they are stored.
 */
function rewriteCollidingToolCallIds(
  toolCalls: ToolCall[],
  priorIds: Set<string>,
): void {
  const seen = new Set(priorIds);
  for (const tc of toolCalls) {
    if (!tc.id || seen.has(tc.id)) {
      const newId = generateOpenAIToolCallId();
      logger.warn("Rewriting duplicate tool call id", {
        oldId: tc.id,
        newId,
      });
      tc.id = newId;
    }
    seen.add(tc.id);
  }
}

/**
 * A subagent keeps its steps in its own history, but its tool results still
 * reach the main session's history service by id. So its calls must not take
 * an id the main session already has, or a result would overwrite one of the
 * main session's.
 */
function mainSessionToolCallIds(): string[] {
  const chatHistorySvc = services.chatHistory;
  if (typeof chatHistorySvc?.getHistory !== "function") return [];
  return getPriorToolCalls(chatHistorySvc.getHistory()).map((tc) => tc.id);
}

/**
 * Records a tool's result on a step that is kept outside the history service
 * (a subagent's own history)
 */
function setLocalToolResult(
  toolCallStates: ToolCallState[],
  toolCallId: string,
  status: ToolStatus,
  content: string,
): void {
  const toolState = toolCallStates.find((ts) => ts.toolCallId === toolCallId);
  if (!toolState) return;
  toolState.status = status;
  toolState.output = [
    { content, name: "Tool Result", description: "Tool execution result" },
  ];
}

/** Records executed tools' results on a step kept outside the history service */
function setLocalToolResults(
  toolCallStates: ToolCallState[],
  results: ToolResultWithStatus[],
): void {
  for (const result of results) {
    setLocalToolResult(
      toolCallStates,
      result.tool_call_id,
      result.status,
      stripImages(result.content) || "",
    );
  }
}

/**
 * Finds calls that repeat the same tool with the same arguments more than
 * maxIdenticalToolCalls times in a row (#12702), counting earlier turns.
 */
function findRepeatedToolCalls(
  toolCalls: ToolCall[],
  priorFingerprints: string[],
): Set<string> {
  const { maxIdenticalToolCalls } = getAgentLoopLimits();
  const sequence = [...priorFingerprints];
  const repeated = new Set<string>();
  for (const tc of toolCalls) {
    const fingerprint = toolCallFingerprint(tc.name, tc.arguments);
    let run = 0;
    for (let i = sequence.length - 1; i >= 0; i--) {
      if (sequence[i] !== fingerprint) break;
      run++;
    }
    if (run >= maxIdenticalToolCalls) {
      repeated.add(tc.id);
    }
    sequence.push(fingerprint);
  }
  return repeated;
}

export async function handleToolCalls(
  options: HandleToolCallsOptions,
): Promise<boolean> {
  const {
    toolCalls,
    chatHistory,
    content,
    callbacks,
    isHeadless,
    usage,
    reasoning,
    signal,
    getPermissions,
    onStepAdded,
  } = options;
  const chatHistorySvc = services.chatHistory;
  const useService =
    typeof chatHistorySvc?.isReady === "function" && chatHistorySvc.isReady();
  if (toolCalls.length === 0) {
    // A reply can be reasoning only. It's stored so it shows and survives
    // /resume; it isn't sent back (see convertFromUnifiedHistory)
    if (content || hasReasoning(reasoning)) {
      if (useService) {
        // Service-driven: write assistant message via service
        chatHistorySvc.addAssistantMessage(
          content,
          undefined,
          usage,
          reasoning,
        );
      } else {
        // Fallback only when service is unavailable
        const message: any = {
          role: "assistant",
          content,
        };
        if (usage) {
          message.usage = usage;
        }
        chatHistory.push({ ...createHistoryItem(message), reasoning });
      }
    }
    return false;
  }

  const history =
    useService && typeof chatHistorySvc.getHistory === "function"
      ? chatHistorySvc.getHistory()
      : chatHistory;
  const priorToolCalls = getPriorToolCalls(history);
  const takenIds = new Set(priorToolCalls.map((tc) => tc.id));
  if (!useService) {
    mainSessionToolCallIds().forEach((id) => takenIds.add(id));
  }
  rewriteCollidingToolCallIds(toolCalls, takenIds);
  const repeatedCallIds = findRepeatedToolCalls(
    toolCalls,
    priorToolCalls.map((tc) => tc.fingerprint),
  );

  // Create tool call states for the ChatHistoryItem
  const toolCallStates: ToolCallState[] = toolCalls.map((tc) => ({
    toolCallId: tc.id,
    toolCall: {
      id: tc.id,
      type: "function" as const,
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.arguments),
      },
    },
    status: "generated",
    parsedArgs: tc.arguments,
  }));

  // Create assistant message with tool calls
  const assistantMessage = {
    role: "assistant" as const,
    content: content || "",
    toolCalls: toolCalls.map((tc) => ({
      id: tc.id,
      type: "function" as const,
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.arguments),
      },
      ...(tc.extra_content && { extra_content: tc.extra_content }),
    })),
  };

  if (useService) {
    // Important: pass ChatCompletion-style toolCalls, not internal ToolCall[]
    chatHistorySvc.addAssistantMessage(
      assistantMessage.content || "",
      assistantMessage.toolCalls,
      usage,
      reasoning,
    );
  } else {
    // Fallback only when service is unavailable
    const messageWithUsage = usage
      ? { ...assistantMessage, usage }
      : assistantMessage;
    chatHistory.push({
      ...createHistoryItem(messageWithUsage, [], toolCallStates),
      reasoning,
    });
  }
  onStepAdded?.(useService ? chatHistorySvc.getHistory() : chatHistory);

  // Cancel calls that repeat the same tool with the same arguments, so a
  // model stuck in a loop gets told instead of re-running the tool
  for (const tc of toolCalls) {
    if (!repeatedCallIds.has(tc.id)) continue;
    const message = `Skipped: ${tc.name} was already called with these exact arguments ${getAgentLoopLimits().maxIdenticalToolCalls} times in a row. Use the earlier result or try a different approach.`;
    logger.warn("Canceling repeated tool call", { name: tc.name });
    callbacks?.onToolStart?.(tc.name, tc.arguments);
    callbacks?.onToolResult?.(message, tc.name, "canceled");
    if (useService) {
      chatHistorySvc.addToolResult(tc.id, message, "canceled");
    } else {
      setLocalToolResult(toolCallStates, tc.id, "canceled", message);
    }
  }

  // Preprocess, then run, the tool calls. The calls after one that runs alone
  // (a subagent, which may change files) come back deferred, and are
  // preprocessed and run once it is done.
  let pending = toolCalls.filter((tc) => !repeatedCallIds.has(tc.id));
  let hasRejection = false;
  while (pending.length > 0) {
    const { preprocessedCalls, errorChatEntries, deferredCalls } =
      await preprocessStreamedToolCalls(isHeadless, pending, callbacks);

    // Add any preprocessing errors to the toolCallStates on the assistant message
    // (NOT as separate history items, which would cause duplicate tool_result messages)
    errorChatEntries.forEach((errorEntry) => {
      const errorContent = capToolResult(stripImages(errorEntry.content) || "");
      if (useService) {
        chatHistorySvc.addToolResult(
          errorEntry.tool_call_id,
          errorContent,
          "errored",
        );
      } else {
        setLocalToolResult(
          toolCallStates,
          errorEntry.tool_call_id,
          "errored",
          errorContent,
        );
      }
    });

    // Execute the valid preprocessed tool calls. executeStreamedToolCalls
    // writes each result to the history service itself; a step kept outside
    // the service gets them here, before a refusal can end the turn.
    const executed = await executeStreamedToolCalls(
      preprocessedCalls,
      callbacks,
      isHeadless,
      signal,
      getPermissions,
    );
    if (!useService) {
      setLocalToolResults(toolCallStates, executed.chatHistoryEntries);
    }
    hasRejection ||= executed.hasRejection;
    pending = deferredCalls;
  }

  // A headless run ends at a refused call, unless it must still answer
  if (endsAtRefusal(isHeadless && hasRejection)) {
    logger.debug(
      "Tool call rejected in headless mode - returning current content",
    );
    return true; // Signal early return needed
  }

  // Results are stored on the step's toolCallStates only, never as separate
  // tool history items, which would send each tool_result twice
  return false;
}

export async function getRequestTools(
  isHeadless: boolean,
  getPermissions: ToolPermissionsSource = readSessionPermissions,
) {
  const availableTools = await getAllAvailableTools(isHeadless);
  const permissions = await getPermissions();

  return availableTools
    .filter((tool) => isToolOffered(tool.name, permissions, isHeadless))
    .map(convertToolToChatCompletionTool);
}
