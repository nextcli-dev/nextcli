import type { ChatHistoryItem, ToolStatus } from "@nextcli/chat-contracts";
import type { ModelConfig } from "@nextcli/config-yaml";
import {
  anthropicRequestThinkingBudget,
  type BaseLlmApi,
  buildModelControlFields,
} from "@nextcli/openai-adapters";
import type { SubagentUsage } from "@nextcli/subagent";
import type {
  ChatCompletionCreateParamsStreaming,
  ChatCompletionTool,
} from "openai/resources.mjs";

import type { CheckpointState } from "../checkpoint/state.js";
import { ToolCallPreview } from "../tools/types.js";
import {
  getModelControlsFor,
  requestControlSettings,
  modelIdentity,
} from "../util/modelSettings.js";

import type { RecordUsage } from "./usageLedger.js";

/** One model call of the agent loop */
export interface ProcessStreamingResponseOptions {
  chatHistory: ChatHistoryItem[];
  model: ModelConfig;
  llmApi: BaseLlmApi;
  abortController: AbortController;
  callbacks?: StreamCallbacks;
  isHeadless?: boolean;
  tools?: ChatCompletionTool[];
  systemMessage: string;
  /** Overrides the model's max_tokens for this call */
  maxTokens?: number;
  /** Turns thinking off for this call, for a model that can */
  thinkingOff?: boolean;
  /**
   * A summary request, already fitted by compactChatHistory. It is sent whole
   * or fails: fitting it again would keep the instruction as the newest turn
   * and drop the conversation.
   */
  isCompacting?: boolean;
  /**
   * Checkpoint compaction's state for this conversation: a kept call records
   * the provider's count of its request in it
   */
  checkpoint?: CheckpointState;
  /** The background preparation this summary call makes, for the trace */
  preparation?: string;
  /**
   * A subagent's call: tagged on the trace and summed for the subagent. Its
   * usage is not the main session's last response.
   */
  subagent?: SubagentCall;
  /** Counts the call's attempts against its run's limits */
  recordUsage?: RecordUsage;
}

/** A subagent's ask, shown in the prompt of the run that started it */
export interface SubagentAsk {
  /** The subagent's name */
  name: string;
  /** The run's Subagent call that started it */
  toolCallId: string;
  /** The Subagent call's description of its task */
  task?: string;
  /** It runs in the background, so refusing its call doesn't stop the turn */
  background?: boolean;
}

/**
 * The Subagent call a child runs for: its model calls are tagged with it on
 * the trace, and add up in `usage`
 */
export interface SubagentCall extends SubagentAsk {
  usage: SubagentUsage;
}

export interface StreamCallbacks {
  /** Foreground compaction, including a failed or interrupted summary. */
  onCompacting?: (active: boolean) => void;
  onContent?: (content: string) => void;
  onContentComplete?: (content: string) => void;
  onToolStart?: (toolName: string, toolArgs?: any, toolCallId?: string) => void;
  onToolResult?: (
    result: string,
    toolName: string,
    status: ToolStatus,
    toolCallId?: string,
  ) => void;
  onToolError?: (error: string, toolName?: string, toolCallId?: string) => void;
  onToolPermissionRequest?: (
    toolName: string,
    toolArgs: any,
    requestId: string,
    preview?: ToolCallPreview[],
    /** Set when a subagent of this run asks */
    subagent?: SubagentAsk,
  ) => void;
  onSystemMessage?: (message: string) => void;
}

/**
 * Request options for a model: its configured completion options, plus the
 * reasoning, fast mode and thinking display chosen in the model menu, in the
 * format of the adapter the request goes through.
 */
export function getCompletionOptions(
  model: ModelConfig,
  options?: { thinkingOff?: boolean },
): Partial<ChatCompletionCreateParamsStreaming> {
  const opts = model.defaultCompletionOptions;
  const isAnthropic = getModelControlsFor(model).format === "anthropic";
  return {
    ...(opts && {
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      frequency_penalty: opts.frequencyPenalty,
      presence_penalty: opts.presencePenalty,
      top_p: opts.topP,
    }),
    // Not OpenAI fields: only the Anthropic adapter reads these
    ...(isAnthropic && opts?.topK !== undefined && { top_k: opts.topK }),
    ...(isAnthropic &&
      opts?.reasoningBudgetTokens !== undefined && {
        nextcli_thinking_budget: opts.reasoningBudgetTokens,
      }),
    ...buildModelControlFields(
      modelIdentity(model),
      requestControlSettings(model, options),
    ),
  } as Partial<ChatCompletionCreateParamsStreaming>;
}

/**
 * The thinking budget a request with the model's settings reserves inside
 * its max_tokens (`maxTokens`, else the request's own): Claude's
 * budget_tokens, as the Anthropic adapter derives it from the configured
 * budget, the effort or the thinking mode. Vertex AI's Claude goes through
 * the same conversion. 0 for adaptive thinking and for other requests:
 * Bedrock's sends no budget, and OpenRouter derives its own.
 */
export function thinkingBudgetOf(
  model: ModelConfig,
  maxTokens?: number,
): number {
  const anthropicRequest =
    getModelControlsFor(model).format === "anthropic" ||
    (model.provider === "vertexai" && model.model.includes("claude"));
  if (!anthropicRequest) {
    return 0;
  }
  // The fields the request sends, nextcli_* included
  const fields = {
    ...getCompletionOptions(model),
    model: model.model,
    ...(maxTokens !== undefined && { max_tokens: maxTokens }),
  } as Parameters<typeof anthropicRequestThinkingBudget>[0];
  return anthropicRequestThinkingBudget(fields);
}
