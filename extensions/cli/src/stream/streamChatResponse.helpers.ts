// Helper functions extracted from streamChatResponse.ts to reduce file size
/* eslint-disable max-lines */

import type {
  ChatHistoryItem,
  ToolStatus,
  Usage,
} from "@nextcli/chat-contracts";
import type { ModelConfig } from "@nextcli/config-yaml";
import type { ContextSnapshot } from "@nextcli/context";
import {
  calculateRequestCost,
  unknownZeroPriceWarning,
} from "@nextcli/llm-info";
import { ContinueError, ContinueErrorReason } from "@nextcli/tool-logic";
import {
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions.mjs";

import { ToolPermissionServiceState } from "src/services/ToolPermissionService.js";

import { rememberResponseUsage } from "../context/lastUsage.js";
import type { RequestPrefix } from "../context/snapshot.js";
import { convertFromUnifiedHistoryWithSystemMessage } from "../conversion/messageConversion.js";
import { safeStderr } from "../init.js";
import { checkToolPermission } from "../permissions/permissionChecker.js";
import {
  type PermissionRequestResult,
  toolPermissionManager,
} from "../permissions/permissionManager.js";
import {
  ToolCallRequest,
  ToolPermissionsSource,
} from "../permissions/types.js";
import { SERVICE_NAMES, serviceContainer } from "../services/index.js";
import { trackSessionUsage } from "../session.js";
import { telemetryService } from "../telemetry/telemetryService.js";
import {
  executeToolCall,
  getAllAvailableTools,
  Tool,
  validateToolCallArgsPresent,
} from "../tools/index.js";
import { ToolInterruptedError } from "../tools/toolInterruptedError.js";
import { PreprocessedToolCall, ToolCall } from "../tools/types.js";
import { traceEvent } from "../trace/trace.js";
import { logger } from "../util/logger.js";
import { fastModeOn } from "../util/modelSettings.js";
import { getModelMaxTokens } from "../util/tokenizer.js";
import {
  parseEnvNumber,
  truncateByLinesAndChars,
} from "../util/truncateOutput.js";

import { AgentLoopLimitError } from "./agentLoopLimitError.js";
import {
  type AgentLoopBudget,
  type LimitWrapUp,
  type PriceSource,
  recordPriceSource,
  wrapUpMessage,
} from "./agentLoopLimits.js";
import {
  sessionHistory,
  type ToolResultWriter,
  writeToSession,
} from "./runHistory.js";
import {
  getCompletionOptions,
  StreamCallbacks,
  type SubagentCall,
} from "./streamChatResponse.types.js";
import type { RecordUsage } from "./usageLedger.js";

export interface ToolResultWithStatus extends ChatCompletionToolMessageParam {
  status: ToolStatus;
}

// Helper function to handle permission denied
export function handlePermissionDenied(
  toolCall: PreprocessedToolCall,
  chatHistoryEntries: ChatCompletionToolMessageParam[],
  callbacks?: StreamCallbacks,
  reason: "user" | "policy" = "user",
): void {
  const deniedMessage =
    reason === "policy"
      ? `Command blocked by security policy`
      : `Permission denied by user`;

  logger.info("Tool call denied", {
    name: toolCall.name,
    arguments: toolCall.arguments,
    reason,
  });

  chatHistoryEntries.push({
    role: "tool",
    tool_call_id: toolCall.id,
    content: deniedMessage,
  });

  callbacks?.onToolResult?.(
    deniedMessage,
    toolCall.name,
    "canceled",
    toolCall.id,
  );
  logger.debug(`Tool call rejected (${reason}) - stopping stream`);
}

// Helper function to request user permission. An interrupt of the turn
// takes the request back.
export async function requestUserPermission(
  toolCall: PreprocessedToolCall,
  callbacks?: StreamCallbacks,
  signal?: AbortSignal,
  isAllowed?: () => Promise<boolean>,
): Promise<PermissionRequestResult> {
  if (!callbacks?.onToolPermissionRequest) {
    return { approved: false };
  }

  const toolCallRequest: ToolCallRequest = {
    name: toolCall.name,
    arguments: toolCall.preprocessResult?.args ?? toolCall.arguments,
    preview: toolCall.preprocessResult?.preview,
  };

  // Set up listener for permissionRequested event
  const handlePermissionRequested = (event: {
    requestId: string;
    toolCall: ToolCallRequest;
  }) => {
    if (event.toolCall.name === toolCall.name) {
      toolPermissionManager.off(
        "permissionRequested",
        handlePermissionRequested,
      );
      // Notify UI about permission request
      callbacks.onToolPermissionRequest!(
        event.toolCall.name,
        event.toolCall.arguments,
        event.requestId,
        event.toolCall.preview,
      );
    }
  };

  toolPermissionManager.on("permissionRequested", handlePermissionRequested);

  // Request permission using the proper API
  const permissionResult = await toolPermissionManager.requestPermission(
    toolCallRequest,
    signal,
    isAllowed,
  );

  // Clean up listener in case the condition above was never met
  // This is a safety net to ensure no listeners are left behind
  toolPermissionManager.off("permissionRequested", handlePermissionRequested);

  return permissionResult;
}

/** The main session's tool permissions */
export const readSessionPermissions: ToolPermissionsSource = async () => {
  const state = await serviceContainer.get<ToolPermissionServiceState>(
    SERVICE_NAMES.TOOL_PERMISSIONS,
  );
  return state.permissions;
};

// Helper function to check if tool permission is needed
export async function checkToolPermissionApproval(
  getPermissions: ToolPermissionsSource,
  toolCall: PreprocessedToolCall,
  callbacks?: StreamCallbacks,
  isHeadless?: boolean,
  signal?: AbortSignal,
): Promise<{
  approved: boolean;
  denialReason?:
    | "user"
    | "policy"
    | "unattended"
    | "outsideWorkingDirectory"
    | "interrupted";
}> {
  const permissions = await getPermissions();
  const unattended = isHeadless || permissions.unattended;
  const permissionCheck = checkToolPermission(toolCall, permissions);
  if (permissionCheck.outsideWorkingDirectory) {
    return { approved: false, denialReason: "outsideWorkingDirectory" };
  }

  if (permissionCheck.permission === "allow") {
    return { approved: true };
  } else if (permissionCheck.permission === "ask") {
    // Nobody can approve a call in a headless run, or in a subagent's with no
    // prompt to ask through. "ask" tools aren't offered there, so it can only
    // get here by policy evaluation
    if (unattended) {
      return { approved: false, denialReason: "unattended" };
    }
    const answer = await requestUserPermission(
      toolCall,
      callbacks,
      signal,
      async () =>
        checkToolPermission(toolCall, await getPermissions()).permission ===
        "allow",
    );
    if (answer.approved) {
      return { approved: true };
    }
    return {
      approved: false,
      denialReason: answer.interrupted ? "interrupted" : "user",
    };
  }

  // Tool blocked by security policy
  return {
    approved: false,
    denialReason: unattended ? "unattended" : "policy",
  };
}

type DenialReason = NonNullable<
  Awaited<ReturnType<typeof checkToolPermissionApproval>>["denialReason"]
>;

const INTERRUPTED_MESSAGE =
  "Canceled: the session was interrupted before this tool ran";

/** What the model is told about a tool call that didn't run */
function deniedMessage(reason: DenialReason): string {
  if (reason === "interrupted") {
    return INTERRUPTED_MESSAGE;
  }
  if (reason === "outsideWorkingDirectory") {
    return `Blocked: this run reads only inside the working directory (${process.cwd()}). Use a relative path to a file there.`;
  }
  if (reason === "user") {
    return `Permission denied by user`;
  }
  return reason === "unattended"
    ? `Blocked by security policy: this tool call isn't allowed in an unattended run. Use a different approach. An operator can allow it with --allow.`
    : `Command blocked by security policy`;
}

/** A chunk with anything the model generated: answer, tool call or reasoning */
export function hasGeneratedToken(chunk: any): boolean {
  const delta = chunk.choices?.[0]?.delta;
  return !!(
    delta &&
    (delta.content ||
      delta.tool_calls ||
      (typeof delta.reasoning_content === "string" &&
        delta.reasoning_content) ||
      (typeof delta.reasoning === "string" && delta.reasoning) ||
      delta.reasoning_details?.length)
  );
}

/**
 * The provider's error for a trace or log line: its first line, at most 200
 * characters, since some providers echo the request in the message.
 */
export function describeError(error: any): { error: string; status?: number } {
  const message = String(error?.message || error).split("\n")[0];
  return {
    error: message.slice(0, 200),
    ...(typeof error?.status === "number" && { status: error.status }),
  };
}

// Helper function to track first token time
export function trackFirstTokenTime(
  firstTokenTime: number | null,
  chunk: any,
  timing: {
    requestStartTime: number;
    /** When the token arrived, if it was held before being yielded */
    arrivedAt?: number;
  },
  model: any,
  tools?: any[],
): number | null {
  if (firstTokenTime === null && hasGeneratedToken(chunk)) {
    const tokenTime = timing.arrivedAt ?? Date.now();
    telemetryService.recordResponseTime(
      tokenTime - timing.requestStartTime,
      model.model,
      "time_to_first_token",
      (tools?.length || 0) > 0,
    );
    return tokenTime;
  }
  return firstTokenTime;
}

// Helper function to process content from a chunk
export function processChunkContent(
  content: string,
  aiResponse: string,
  callbacks?: StreamCallbacks,
  isHeadless?: boolean,
): string {
  const updatedResponse = aiResponse + content;

  if (callbacks?.onContent) {
    callbacks.onContent(content);
  } else if (!isHeadless) {
    process.stdout.write(content);
  }

  return updatedResponse;
}

// Every tool result passes through this cap before it reaches the model, so a
// tool without its own limit (MCP servers, errors with full stderr) cannot
// flood the context (#12700). Tools with tighter limits stay below it.
const DEFAULT_TOOL_RESULT_MAX_CHARS = 100_000;
const DEFAULT_TOOL_RESULT_MAX_LINES = 4000;

export function capToolResult(result: string): string {
  return truncateByLinesAndChars(
    result,
    parseEnvNumber(
      process.env.CONTINUE_CLI_TOOL_RESULT_MAX_LINES,
      DEFAULT_TOOL_RESULT_MAX_LINES,
    ),
    parseEnvNumber(
      process.env.CONTINUE_CLI_TOOL_RESULT_MAX_CHARS,
      DEFAULT_TOOL_RESULT_MAX_CHARS,
    ),
    "tool output",
  ).output;
}

function isCompleteJson(text: string): boolean {
  if (!text) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// Helper function to handle tool call delta
export function processToolCallDelta(
  toolCallDelta: any,
  toolCallsMap: Map<string, ToolCall>,
  indexToIdMap: Map<number, string>,
): void {
  let toolCallId: string | undefined;

  // If we have an ID, use it and map the index
  if (toolCallDelta.id) {
    toolCallId = toolCallDelta.id;
    if (toolCallDelta.index !== undefined && toolCallId) {
      indexToIdMap.set(toolCallDelta.index, toolCallId);
    }
  } else if (toolCallDelta.index !== undefined) {
    // No ID, but we have an index - look up the ID from our map
    toolCallId = indexToIdMap.get(toolCallDelta.index);
  }

  if (!toolCallId) {
    logger.warn("Tool call delta without ID or valid index mapping", {
      toolCallDelta,
    });
    return;
  }

  // A named delta for an id whose call is already complete is a second call
  // reusing the id (#12626). Some providers always send index 0, so the index
  // can't tell them apart. Store it under a new key; handleToolCalls gives it
  // a fresh id.
  const existing = toolCallsMap.get(toolCallId);
  if (
    existing &&
    toolCallDelta.function?.name &&
    existing.name &&
    isCompleteJson(existing.argumentsStr)
  ) {
    let suffix = 1;
    while (toolCallsMap.has(`${toolCallId}#${suffix}`)) suffix++;
    const newKey = `${toolCallId}#${suffix}`;
    toolCallsMap.set(newKey, {
      id: toolCallId,
      name: "",
      arguments: {},
      argumentsStr: "",
      startNotified: false,
    });
    if (toolCallDelta.index !== undefined) {
      indexToIdMap.set(toolCallDelta.index, newKey);
    }
    toolCallId = newKey;
  } else if (toolCallDelta.id && toolCallsMap.has(`${toolCallId}#1`)) {
    // Later deltas for a reused id belong to the newest call with that id
    let suffix = 1;
    while (toolCallsMap.has(`${toolCallId}#${suffix + 1}`)) suffix++;
    toolCallId = `${toolCallId}#${suffix}`;
  }

  // Create tool call entry if it doesn't exist
  if (!toolCallsMap.has(toolCallId)) {
    toolCallsMap.set(toolCallId, {
      id: toolCallId,
      name: "",
      arguments: {},
      argumentsStr: "",
      startNotified: false,
    });
  }

  const toolCall = toolCallsMap.get(toolCallId);
  if (!toolCall) {
    logger.warn("Tool call not found in map", { toolCallId });
    return;
  }

  // Update name
  if (toolCallDelta.function?.name) {
    toolCall.name = toolCallDelta.function.name;
  }

  // Accumulate arguments
  if (toolCallDelta.function?.arguments) {
    toolCall.argumentsStr += toolCallDelta.function.arguments;

    // Try to parse when we might have complete JSON
    try {
      toolCall.arguments = JSON.parse(toolCall.argumentsStr);
      toolCall.startNotified = true;
    } catch {
      // JSON not complete yet, continue
    }
  }

  // Capture extra_content
  if (toolCallDelta.extra_content) {
    toolCall.extra_content = toolCallDelta.extra_content;
  }
}

/**
 * Whether a chunk's usage reports the call. An all-zero usage object reports
 * nothing: priced as it stands, the call would be free.
 */
export function reportsUsage(
  usage:
    | { prompt_tokens?: number; completion_tokens?: number }
    | null
    | undefined,
): boolean {
  return !!usage && (usage.prompt_tokens || usage.completion_tokens || 0) > 0;
}

// Simple fallback cost calculation for unknown models
function calculateFallbackCost(
  inputTokens: number,
  outputTokens: number,
): number {
  // Default pricing: $1/MTok input, $2/MTok output
  return (inputTokens * 1 + outputTokens * 2) / 1_000_000;
}

const warnedUnknownPrices = new Set<string>();

/**
 * Warns once per model per run when the catalog lists the model at $0,
 * which means its price is unknown: on stderr in headless runs, in the chat
 * otherwise. The cost is then estimated, so --max-cost still counts it. A
 * model with configured `pricing` is priced by it, so there's no warning.
 */
export function warnUnknownZeroPrice(
  model: any,
  isHeadless: boolean,
  callbacks?: StreamCallbacks,
): void {
  if (model.pricing) return;
  const provider = String(model.provider ?? "");
  const key = `${provider}\n${model.model}\n${model.apiBase ?? ""}`;
  if (warnedUnknownPrices.has(key)) return;
  const warning = unknownZeroPriceWarning(provider, model.model, model.apiBase);
  if (!warning) return;
  warnedUnknownPrices.add(key);
  logger.warn(warning);
  if (isHeadless) {
    safeStderr(`Warning: ${warning}\n`);
  } else {
    callbacks?.onSystemMessage?.(`Warning: ${warning}`);
  }
}

/** Forgets the models already warned about, for tests */
export function forgetUnknownPriceWarnings(): void {
  warnedUnknownPrices.clear();
}

/**
 * Prices one request the same way the run's cost is tracked: by the
 * configured provider and host (calculateRequestCost lists the order),
 * else at the flat fallback rate, so a price is never zero
 */
export function priceRequest(
  model: any,
  usage: Usage,
): { cost: number; priced: PriceSource; catalogDate?: string } {
  const costBreakdown = calculateRequestCost(
    String(model.provider ?? ""),
    model.model,
    usage,
    {
      apiBase: model.apiBase,
      estimateUnknown: true,
      fast: fastModeOn(model),
      pricing: model.pricing,
    },
  );
  if (costBreakdown) {
    return {
      cost: costBreakdown.cost,
      priced: costBreakdown.priced ?? "exact",
      ...(costBreakdown.catalogDate && {
        catalogDate: costBreakdown.catalogDate,
      }),
    };
  }
  return {
    cost: calculateFallbackCost(usage.promptTokens, usage.completionTokens),
    priced: "fallback",
  };
}

/** Output tokens kept for the final answer, reasoning included */
export const FINAL_ANSWER_TOKENS = 16_000;

/** A roomy final answer, used only when the money left covers it */
export const MIN_FINAL_ANSWER_TOKENS = 4096;

/** The shortest final answer, so a nearly exhausted budget can still reply */
export const SHORT_FINAL_ANSWER_TOKENS = 256;

/**
 * The output a final answer is always given under --max-cost: room to think
 * (a model with a thinking budget spends tokens on that first) and to write
 */
export function guaranteedFinalAnswerTokens(model: any): number {
  const thinkingBudget = model.defaultCompletionOptions?.reasoningBudgetTokens;
  return Math.max(
    MIN_FINAL_ANSWER_TOKENS,
    typeof thinkingBudget === "number" ? thinkingBudget + 1024 : 0,
  );
}

/**
 * How much bigger the prompt of the final call may be than the history now.
 * The call before it adds its tool results, which can be several files.
 */
export const FINAL_PROMPT_GROWTH = 1.25;

/**
 * What the final call of a run would cost if it were made after one more
 * model call: a bigger prompt, and the most output a final answer can use.
 * This is what --max-cost keeps in reserve. A reasoning model thinks before it
 * writes, and a final answer that runs out of tokens while thinking is empty,
 * so the reserve is for a full-size answer, not the smallest one.
 */
export function estimateFinalCallCost(
  model: any,
  historyTokens: number,
): number {
  return estimateFinalAnswerCost(
    model,
    Math.ceil(historyTokens * FINAL_PROMPT_GROWTH),
  );
}

/**
 * What a final answer to this prompt would cost.
 * By default it counts the most output a final answer can use.
 */
export function estimateFinalAnswerCost(
  model: any,
  promptTokens: number,
  outputTokens = FINAL_ANSWER_TOKENS,
): number {
  return priceRequest(model, {
    promptTokens,
    completionTokens: Math.min(outputTokens, getModelMaxTokens(model)),
  }).cost;
}

/**
 * Output tokens the last call of a run may use so the run stays within
 * --max-cost: what the money left buys after the prompt. A short floor still
 * leaves room for an answer when almost nothing is left. The larger floor
 * applies only when the budget covers it. Undefined when there is no cost limit.
 */
export function finalAnswerMaxTokens(
  model: any,
  costLeft: number | undefined,
  promptTokens: number,
): number | undefined {
  if (costLeft === undefined) {
    return undefined;
  }
  const promptCost = priceRequest(model, {
    promptTokens,
    completionTokens: 0,
  }).cost;
  const outputCostPerToken =
    priceRequest(model, { promptTokens: 0, completionTokens: 1_000_000 }).cost /
    1_000_000;
  const affordable =
    outputCostPerToken > 0
      ? Math.floor(Math.max(0, costLeft - promptCost) / outputCostPerToken)
      : Infinity;
  const roomyFloor = guaranteedFinalAnswerTokens(model);
  const floor =
    affordable >= roomyFloor ? roomyFloor : SHORT_FINAL_ANSWER_TOKENS;
  return Math.min(
    getModelMaxTokens(model),
    FINAL_ANSWER_TOKENS,
    Math.max(floor, affordable),
  );
}

export async function compiledRequest(input: {
  model: ModelConfig;
  chatHistory: ChatHistoryItem[];
  systemMessage?: string;
  tools?: ChatCompletionTool[];
  thinkingOff?: boolean;
}): Promise<{
  /** For the trace, unset when tracing is off */
  traced: { context?: ContextSnapshot; prefix?: RequestPrefix };
  messages: ChatCompletionMessageParam[];
}> {
  const { tracedContext, tracedPrefix } = await import(
    "../context/snapshot.js"
  );
  const context = await tracedContext(input);
  const messages = convertFromUnifiedHistoryWithSystemMessage(
    input.chatHistory,
    input.systemMessage ?? "",
    { model: input.model.model },
  ) as ChatCompletionMessageParam[];
  const prefix = await tracedPrefix({
    model: input.model,
    settings: getCompletionOptions(input.model, {
      thinkingOff: input.thinkingOff,
    }),
    systemMessage: input.systemMessage ?? "",
    tools: input.tools,
    messages,
  });
  return { traced: { context, prefix }, messages };
}

/**
 * Provider usage, when the response actually carried it. Estimates and
 * objects with no token counts are not usage /context can call measured.
 */
export function providerMeasuredUsage(fullUsage: any): Usage | undefined {
  if (!fullUsage || typeof fullUsage !== "object") {
    return undefined;
  }
  const prompt = fullUsage.prompt_tokens;
  const completion = fullUsage.completion_tokens;
  if (typeof prompt !== "number" && typeof completion !== "number") {
    return undefined;
  }
  const usage = toUsage(fullUsage, 0, 0);
  return {
    ...usage,
    promptTokens: typeof prompt === "number" ? prompt : 0,
    completionTokens: typeof completion === "number" ? completion : 0,
  };
}

/** The provider usage object, or the estimated counts when the provider sent none. */
export function toUsage(
  fullUsage: any,
  inputTokens: number,
  outputTokens: number,
): Usage {
  if (!fullUsage) {
    return {
      promptTokens: inputTokens,
      completionTokens: outputTokens,
    };
  }
  const details = fullUsage.prompt_tokens_details;
  // DeepSeek's own API reports cache hits only as prompt_cache_hit_tokens
  const cachedTokens =
    details?.cache_read_tokens ??
    details?.cached_tokens ??
    fullUsage.prompt_cache_hit_tokens;
  return {
    promptTokens: fullUsage.prompt_tokens,
    completionTokens: fullUsage.completion_tokens,
    promptTokensDetails:
      details || cachedTokens !== undefined
        ? {
            cachedTokens,
            // DashScope's explicit cache reports writes under Anthropic's name
            cacheWriteTokens:
              details?.cache_write_tokens ??
              details?.cache_creation_input_tokens,
          }
        : undefined,
  };
}

// Helper function to record telemetry
export function recordStreamTelemetry(options: {
  requestStartTime: number;
  responseEndTime: number;
  inputTokens: number;
  outputTokens: number;
  model: any;
  tools?: any[];
  fullUsage?: any;
  /** Counts and names only. Written to the trace, not the log line. */
  context?: ContextSnapshot;
  /** Digests of what the request repeats, for the trace */
  prefix?: RequestPrefix;
  /**
   * A compaction summary. Its usage is not the conversation's last response.
   */
  skipLastUsage?: boolean;
  /**
   * A subagent's call: tagged on the trace and added to its usage. Its usage
   * is not the main session's last response, which the status bar and
   * /context read.
   */
  subagent?: SubagentCall;
  /** Counts the call against its run's limits */
  recordUsage?: RecordUsage;
  /** What only the caller knows, for the "Model call" log line and trace */
  call: {
    finishReason?: string;
    ttftMs?: number;
    contentChars?: number;
    reasoningChars?: number;
    toolCalls?: string[];
    /** An attempt that failed partway and was not used */
    discarded?: boolean;
    /** The user stopped the call */
    aborted?: boolean;
    /** Why the attempt failed, from describeError */
    error?: string;
    status?: number;
    /** A checkpoint preparation's summary call: its id */
    preparation?: string;
  };
}): number {
  const {
    requestStartTime,
    responseEndTime,
    inputTokens,
    outputTokens,
    model,
    tools,
    fullUsage,
  } = options;
  const totalDuration = responseEndTime - requestStartTime;

  // Calculate cost using comprehensive pricing that includes caching
  const usage = toUsage(fullUsage, inputTokens, outputTokens);
  // Kept responses only. An estimate, a discarded retry, an interrupt that
  // never received usage, and the compaction summary are not "Measured".
  const measured = providerMeasuredUsage(fullUsage);
  if (
    measured &&
    !options.call.discarded &&
    !options.skipLastUsage &&
    !options.subagent
  ) {
    rememberResponseUsage(measured);
  }

  const { cost, catalogDate, ...price } = priceRequest(model, usage);
  let priced: PriceSource = price.priced;
  // No usage came back (a provider that sends none, a stream cut off before
  // its usage chunk): the tokens are the caller's estimate, so the price is
  // at best estimated. Never zero, so --max-cost still counts the call.
  if (!fullUsage && priced !== "fallback") {
    priced = "estimated";
  }
  recordPriceSource(priced, catalogDate);

  // Use tokens from fullUsage if available, otherwise use the passed params
  const actualInputTokens = fullUsage?.prompt_tokens ?? inputTokens;
  const actualOutputTokens = fullUsage?.completion_tokens ?? outputTokens;

  telemetryService.recordTokenUsage(actualInputTokens, "input", model.model);
  telemetryService.recordTokenUsage(actualOutputTokens, "output", model.model);

  // Record cache tokens if available: the same cache reads that were priced
  const cacheReadTokens = usage.promptTokensDetails?.cachedTokens;
  if (cacheReadTokens) {
    telemetryService.recordTokenUsage(
      cacheReadTokens,
      "cacheRead",
      model.model,
    );
  }
  const cacheWriteTokens = usage.promptTokensDetails?.cacheWriteTokens;
  if (cacheWriteTokens) {
    telemetryService.recordTokenUsage(
      cacheWriteTokens,
      "cacheCreation",
      model.model,
    );
  }

  telemetryService.recordCost(cost, model.model);
  trackSessionUsage(cost, usage);
  if (options.subagent) {
    addSubagentUsage(options.subagent, usage, cost, !options.call.discarded);
  }
  options.recordUsage?.({
    tokens: usage.promptTokens + usage.completionTokens,
    cost,
  });

  telemetryService.recordResponseTime(
    totalDuration,
    model.model,
    "total_response_time",
    (tools?.length || 0) > 0,
  );

  telemetryService.logApiRequest({
    model: model.model,
    durationMs: totalDuration,
    success: !options.call.error,
    inputTokens: actualInputTokens,
    outputTokens: actualOutputTokens,
    costUsd: cost,
  });

  const attrs = {
    model: model.model,
    // As the provider sent it, so its cache fields show as they are
    usage: fullUsage ?? {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      estimated: true,
    },
    costUsd: cost,
    priced,
    prefix: options.prefix,
    // A compaction's summary call, told apart from the conversation's own
    purpose: options.skipLastUsage ? "summary" : undefined,
    subagent: subagentTag(options.subagent),
    ...options.call,
  };
  writeCallRecord(
    attrs,
    { ts: requestStartTime, dur: totalDuration },
    options.context,
  );

  return cost;
}

/**
 * A checkpoint preparation stopped before any chunk came back. Its prompt
 * was sent, so it is priced from the request's estimate, never $0: the
 * --max-cost check and the eval's cost of unused preparations count it.
 */
export function priceAbortedPreparation(options: {
  model: any;
  requestStartTime: number;
  inputTokens: number;
  preparation: string;
  context?: ContextSnapshot;
  prefix?: RequestPrefix;
  recordUsage?: RecordUsage;
}): void {
  recordStreamTelemetry({
    requestStartTime: options.requestStartTime,
    responseEndTime: Date.now(),
    inputTokens: options.inputTokens,
    outputTokens: 0,
    model: options.model,
    context: options.context,
    prefix: options.prefix,
    skipLastUsage: true,
    recordUsage: options.recordUsage,
    call: { aborted: true, preparation: options.preparation },
  });
}

/** Which subagent made a call, on its log line and trace record */
function subagentTag(subagent: SubagentCall | undefined) {
  return subagent && { name: subagent.name, toolCallId: subagent.toolCallId };
}

/** Adds a subagent's call to what its run used */
function addSubagentUsage(
  subagent: SubagentCall,
  usage: Usage,
  cost: number,
  kept: boolean,
): void {
  subagent.usage.calls += kept ? 1 : 0;
  subagent.usage.promptTokens += usage.promptTokens;
  subagent.usage.completionTokens += usage.completionTokens;
  subagent.usage.cost += cost;
}

/** One record per model call attempt: a cn.log line at verbose, and the trace */
function writeCallRecord(
  attrs: Record<string, unknown>,
  timing: { ts: number; dur: number },
  context?: ContextSnapshot,
): void {
  // The log line would print an unset field as "[undefined]"
  const set = Object.fromEntries(
    Object.entries(attrs).filter(([, value]) => value !== undefined),
  );
  logger.verbose("Model call", { ...set, durationMs: timing.dur });
  traceEvent("llm.request", context ? { ...set, context } : set, timing);
}

/**
 * Records a model call that threw before any chunk: the provider failed, or
 * the user aborted. An attempt that had chunks is recorded as discarded.
 */
export function recordFailedCall(options: {
  model: any;
  requestStartTime: number;
  error: any;
  aborted: boolean;
  context?: ContextSnapshot;
  prefix?: RequestPrefix;
  /** A compaction's summary call, tagged as one */
  summary?: boolean;
  /** A checkpoint preparation's summary call: its id */
  preparation?: string;
  /** A subagent's call, tagged with it */
  subagent?: SubagentCall;
}): void {
  const { model, requestStartTime, aborted } = options;
  const durationMs = Date.now() - requestStartTime;
  const failure = describeError(options.error);
  telemetryService.logApiRequest({
    model: model.model,
    durationMs,
    success: false,
    error: failure.error,
  });
  writeCallRecord(
    {
      model: model.model,
      ...failure,
      aborted,
      prefix: options.prefix,
      purpose: options.summary ? "summary" : undefined,
      preparation: options.preparation,
      subagent: subagentTag(options.subagent),
    },
    { ts: requestStartTime, dur: durationMs },
    options.context,
  );
}

/**
 * Processes tool calls by validating and preprocessing them
 * @param toolCalls - The raw tool calls from the LLM
 * @param callbacks - Optional callbacks for notifying of events
 * @returns - Preprocessed tool calls that are ready for execution, and the
 * calls after the first group that runs apart, left unprocessed. That group
 * may change files (subagents), and an Edit computes the new file content when
 * it is preprocessed, so they are preprocessed once it is done.
 */
export async function preprocessStreamedToolCalls(
  isHeadless: boolean,
  toolCalls: ToolCall[],
  callbacks?: StreamCallbacks,
): Promise<{
  preprocessedCalls: PreprocessedToolCall[];
  errorChatEntries: ChatCompletionToolMessageParam[];
  deferredCalls: ToolCall[];
}> {
  const preprocessedCalls: PreprocessedToolCall[] = [];
  const errorChatEntries: ChatCompletionToolMessageParam[] = [];

  // Process each tool call
  for (const [index, toolCall] of toolCalls.entries()) {
    const previous = preprocessedCalls.at(-1)?.tool;
    if (previous?.runsApart && previous.name !== toolCall.name) {
      return {
        preprocessedCalls,
        errorChatEntries,
        deferredCalls: toolCalls.slice(index),
      };
    }

    const startTime = Date.now();
    try {
      const availableTools: Tool[] = await getAllAvailableTools(isHeadless);
      const tool = availableTools.find((t) => t.name === toolCall.name);
      if (!tool) {
        throw new Error(`Tool ${toolCall.name} not found`);
      }

      validateToolCallArgsPresent(toolCall, tool);

      const preprocessedCall: PreprocessedToolCall = {
        ...toolCall,
        tool,
      };

      if (tool.preprocess) {
        logger.debug("Preprocessing tool call args", {
          name: toolCall.name,
          arguments: toolCall.arguments,
        });
        const preprocessed = await tool.preprocess(toolCall.arguments);
        preprocessedCall.preprocessResult = preprocessed;
      }

      preprocessedCalls.push(preprocessedCall);
    } catch (error) {
      // Notify the UI about the tool start, even though it failed
      callbacks?.onToolStart?.(toolCall.name, toolCall.arguments, toolCall.id);

      const errorReason =
        error instanceof ContinueError
          ? error.reason
          : ContinueErrorReason.Unknown;

      const errorMessage =
        error instanceof Error ? error.message : String(error);

      logger.error("Invalid tool call", {
        name: toolCall.name,
        error: errorMessage,
      });

      const duration = Date.now() - startTime;
      telemetryService.logToolResult({
        toolName: toolCall.name,
        success: false,
        durationMs: duration,
        error: errorMessage,
        errorReason,
        // modelName, TODO
      });
      // Add error to chat history
      errorChatEntries.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: errorMessage,
      });

      // Notify about the error
      callbacks?.onToolError?.(errorMessage, toolCall.name, toolCall.id);
    }
  }

  return { preprocessedCalls, errorChatEntries, deferredCalls: [] };
}

/**
 * Executes preprocessed tool calls, handling permissions and results
 * @param preprocessedCalls - The preprocessed tool calls ready for execution
 * @param callbacks - Optional callbacks for notifying of events
 * @param getPermissions - The permissions the calls are checked against
 * @param writeResult - Where each call's status and result go as they come:
 * the main session's history service by default, or a subagent's own step
 * @param budget - The run's limits, which a subagent a call starts counts
 * against
 * @returns - Chat history entries with tool results and status information
 */
// eslint-disable-next-line max-params
export async function executeStreamedToolCalls(
  preprocessedCalls: PreprocessedToolCall[],
  callbacks?: StreamCallbacks,
  isHeadless?: boolean,
  signal?: AbortSignal,
  getPermissions: ToolPermissionsSource = readSessionPermissions,
  writeResult: ToolResultWriter = writeToSession,
  budget?: AgentLoopBudget,
): Promise<{
  hasRejection: boolean;
  chatHistoryEntries: ToolResultWithStatus[];
}> {
  // Strategy: queue permissions (preserve order), then run approved tools in parallel.
  // Calls of a runsApart tool run beside each other only: they wait for the
  // calls before them, and the calls after them wait for all of them.
  // If any permission is rejected, cancel the remaining tools in this batch.
  //
  // NOTE: parallelToolCallCount is passed to each tool so they can divide their
  // output limits accordingly to avoid context overflow. Bash/Read do this for now
  const parallelToolCallCount = preprocessedCalls.length;

  type IndexedCall = { index: number; call: PreprocessedToolCall };
  const indexedCalls: IndexedCall[] = preprocessedCalls.map((call, index) => ({
    index,
    call,
  }));

  const entriesByIndex = new Map<number, ToolResultWithStatus>();
  const execPromises: Promise<void>[] = [];
  const apartPromises: Promise<void>[] = [];

  let hasRejection = false;

  // Records a tool call that will not run, so history still has its result
  const cancelCall = (
    index: number,
    call: PreprocessedToolCall,
    message: string,
  ) => {
    entriesByIndex.set(index, {
      role: "tool",
      tool_call_id: call.id,
      content: message,
      status: "canceled",
    });
    callbacks?.onToolResult?.(message, call.name, "canceled", call.id);
    writeResult(call.id, "canceled", message);
    hasRejection = true;
  };

  // Permission phase (sequential)
  for (const { index, call } of indexedCalls) {
    // Do not cancel subsequent tools after a rejection; handle each independently

    // #12701: never start a tool once the turn has been interrupted
    if (signal?.aborted) {
      cancelCall(index, call, INTERRUPTED_MESSAGE);
      continue;
    }

    try {
      logger.debug("Checking tool permissions", {
        name: call.name,
        arguments: call.arguments,
      });

      // Notify tool start before permission check to display in UI fallbacks
      callbacks?.onToolStart?.(call.name, call.arguments, call.id);

      // Check tool permissions using helper
      const permissionResult = await checkToolPermissionApproval(
        getPermissions,
        call,
        callbacks,
        isHeadless,
        signal,
      );

      if (!permissionResult.approved) {
        // Permission denied: create entry with canceled status
        cancelCall(
          index,
          call,
          deniedMessage(permissionResult.denialReason ?? "user"),
        );
        continue;
      }

      await Promise.all(call.tool.runsApart ? execPromises : apartPromises);

      // The permission prompt, or the calls before it, may have waited while
      // the turn was interrupted
      if (signal?.aborted) {
        cancelCall(index, call, INTERRUPTED_MESSAGE);
        continue;
      }

      // Immediately mark as calling for instant UI feedback
      writeResult(call.id, "calling");

      // Start execution immediately for approved calls
      const execution = (async () => {
        try {
          logger.debug("Executing tool", {
            name: call.name,
            arguments: call.arguments,
          });

          const toolResult = capToolResult(
            await executeToolCall(call, {
              parallelToolCallCount,
              signal,
              showOutput: (output) =>
                writeResult(call.id, "calling", output, true),
              budget,
              onPermissionRequest: callbacks?.onToolPermissionRequest,
            }),
          );
          const entry: ToolResultWithStatus = {
            role: "tool",
            tool_call_id: call.id,
            content: toolResult,
            status: "done",
          };
          entriesByIndex.set(index, entry);
          callbacks?.onToolResult?.(toolResult, call.name, "done", call.id);
          writeResult(call.id, "done", toolResult);
        } catch (error) {
          // Interrupted between approval and the tool starting
          if (error instanceof ToolInterruptedError) {
            cancelCall(index, call, INTERRUPTED_MESSAGE);
            return;
          }
          const errorMessage = capToolResult(
            `Error executing tool ${call.name}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          logger.error("Tool execution failed", {
            name: call.name,
            error: errorMessage,
          });
          entriesByIndex.set(index, {
            role: "tool",
            tool_call_id: call.id,
            content: errorMessage,
            status: "errored",
          });
          callbacks?.onToolError?.(errorMessage, call.name, call.id);
          writeResult(call.id, "errored", errorMessage);
        }
      })();
      (call.tool.runsApart ? apartPromises : execPromises).push(execution);
    } catch (error) {
      const errorMessage = capToolResult(
        `Error checking permissions for ${call.name}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      logger.error("Permission check failed", {
        name: call.name,
        error: errorMessage,
      });
      entriesByIndex.set(index, {
        role: "tool",
        tool_call_id: call.id,
        content: errorMessage,
        status: "errored",
      });
      callbacks?.onToolError?.(errorMessage, call.name, call.id);
      // Treat permission errors like execution errors but do not stop the batch
      writeResult(call.id, "errored", errorMessage);
    }
  }

  await Promise.all([...execPromises, ...apartPromises]);

  // Assemble final entries in original order
  const chatHistoryEntries: ToolResultWithStatus[] = preprocessedCalls
    .map((_, index) => entriesByIndex.get(index))
    .filter((e): e is ToolResultWithStatus => !!e);

  return {
    hasRejection,
    chatHistoryEntries,
  };
}

// Adds a user message to the run's history: the main session's through
// ChatHistoryService, a run's own in place
export function addUserMessage(
  chatHistory: ChatHistoryItem[],
  content: string,
  ownHistory = false,
): ChatHistoryItem[] {
  const chatHistorySvc = sessionHistory(ownHistory);
  if (chatHistorySvc) {
    chatHistorySvc.addUserMessage(content);
    return chatHistorySvc.getHistory();
  }
  chatHistory.push({
    message: {
      role: "user",
      content,
    },
    contextItems: [],
  });
  return chatHistory;
}

/** The answer so far: a turn that ends replaces it, and headless keeps the latest text */
export function updateFinalResponse(
  content: string,
  shouldContinue: boolean,
  isHeadless: boolean,
  currentFinalResponse: string,
): string {
  if (!shouldContinue) {
    return content;
  } else if (isHeadless && content) {
    return content;
  }
  return currentFinalResponse;
}

// The main session's history from the service; a run that keeps its own
// history goes on with it
export function refreshChatHistoryFromService(
  chatHistory: ChatHistoryItem[],
  ownHistory: boolean,
): ChatHistoryItem[] {
  const chatHistorySvc = sessionHistory(ownHistory);
  if (chatHistorySvc) {
    try {
      return chatHistorySvc.getHistory();
    } catch {}
  }
  return chatHistory;
}

// Starts one model call. A run already past its turn, token or cost limit
// throws instead of calling; past its --max-time deadline it still makes the
// final call.
export function applyTurnLimit(
  budget: AgentLoopBudget,
  chatHistory: ChatHistoryItem[],
  ownHistory = false,
): { wrapUp: LimitWrapUp | undefined; chatHistory: ChatHistoryItem[] } {
  const wrapUp = budget.nextTurn();
  if (wrapUp?.stop) {
    throw new AgentLoopLimitError(wrapUp);
  }
  return {
    wrapUp,
    chatHistory: wrapUp
      ? addUserMessage(chatHistory, wrapUpMessage(wrapUp), ownHistory)
      : chatHistory,
  };
}
