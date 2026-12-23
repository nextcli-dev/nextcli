import type { PriceSource } from "@nextcli/llm-info";
import type { TurnCheckpoint } from "@nextcli/snapshot";

export interface Usage {
  completionTokens: number;
  promptTokens: number;
  promptTokensDetails?: {
    cachedTokens?: number;
    /** This an Anthropic-specific property */
    cacheWriteTokens?: number;
    audioTokens?: number;
  };
  completionTokensDetails?: {
    acceptedPredictionTokens?: number;
    reasoningTokens?: number;
    rejectedPredictionTokens?: number;
    audioTokens?: number;
  };
}

export interface SessionUsage extends Usage {
  /** Total cumulative cost in USD for all LLM API calls in this session */
  totalCost: number;
}

export interface Session<TItem = ChatHistoryItem> {
  sessionId: string;
  title: string;
  workspaceDirectory: string;
  history: TItem[];
  /** Optional: per-session UI mode (chat/agent/plan/background) */
  mode?: MessageModes;
  /** Optional: title of the selected chat model for this session */
  chatModelTitle?: string | null;
  /** Optional: cumulative usage and cost for all LLM API calls in this session */
  usage?: SessionUsage;
}

export interface BaseSessionMetadata {
  sessionId: string;
  title: string;
  dateCreated: string;
  workspaceDirectory: string;
  messageCount?: number;
}

export type ChatMessageRole =
  | "user"
  | "assistant"
  | "thinking"
  | "system"
  | "tool";

export type TextMessagePart = {
  type: "text";
  text: string;
};

export type ImageMessagePart = {
  type: "imageUrl";
  imageUrl: { url: string };
};

export type MessagePart = TextMessagePart | ImageMessagePart;

export type MessageContent = string | MessagePart[];

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolCallDelta {
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface ToolResultChatMessage {
  role: "tool";
  content: string;
  toolCallId: string;
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

export interface UserChatMessage {
  role: "user";
  content: MessageContent;
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

export interface ThinkingChatMessage {
  role: "thinking";
  content: MessageContent;
  signature?: string;
  redactedThinking?: string;
  toolCalls?: ToolCallDelta[];
  reasoning_details?: {
    signature?: string;
    [key: string]: any;
  }[];
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

/**
 * This is meant to be equivalent to the OpenAI [usage object](https://platform.openai.com/docs/api-reference/chat/object#chat/object-usage)
 * but potentially with additional information that is needed for other providers.
 */
export interface AssistantChatMessage {
  role: "assistant";
  content: MessageContent;
  toolCalls?: ToolCallDelta[];
  usage?: Usage;
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

export interface SystemChatMessage {
  role: "system";
  content: string;
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

export type ChatMessage =
  | UserChatMessage
  | AssistantChatMessage
  | ThinkingChatMessage
  | SystemChatMessage
  | ToolResultChatMessage;

export interface ContextItemId {
  providerTitle: string;
  itemId: string;
}

export type ContextItemUriTypes = "file" | "url";

export interface ContextItemUri {
  type: ContextItemUriTypes;
  value: string;
}

export interface ContextItem {
  content: string;
  name: string;
  description: string;
  editing?: boolean;
  editable?: boolean;
  icon?: string;
  uri?: ContextItemUri;
  hidden?: boolean;
  status?: string;
}

export interface ContextItemWithId extends ContextItem {
  id: ContextItemId;
}

export interface InputModifiers {
  useCodebase: boolean;
  noContext: boolean;
}

export interface PromptLog {
  modelTitle: string;
  modelProvider: string;
  prompt: string;
  completion: string;
  /**
   * How the provider stream ended, for providers on the OpenAI adapter:
   * the last `finish_reason` it sent ("stop", "length", "tool_calls", ...).
   * Undefined when the provider path doesn't report it.
   */
  finishReason?: string;
  /** The adapter stream closed without any chunk carrying a finish reason */
  streamEndedWithoutFinish?: boolean;
  /** Output tokens the provider reported for this call, thinking included */
  outputTokens?: number;
  /** The token usage the provider reported for this call, when it did */
  usage?: Usage;
  /**
   * The call's cost in USD, priced as the CLI prices a request. Unset when
   * the provider sent no usage or the price is unknown, never zero for that.
   */
  costUsd?: number;
  /** How `costUsd` was priced */
  priced?: PriceSource;
}

export type MessageModes = "chat" | "agent" | "plan" | "background";

export type ToolStatus =
  | "generating" // Tool call arguments are being streamed from the LLM
  | "generated" // Tool call is complete and ready for execution (awaiting approval)
  | "calling" // Tool is actively being executed
  | "errored" // Tool execution failed with an error
  | "done" // Tool execution completed successfully
  | "canceled"; // Tool call was canceled by user or system

/**
 * Fields both hosts persist for a tool call. The IDE adds its tool callback
 * and MCP UI state on its own extension of this type.
 */
export interface ToolCallState {
  toolCallId: string;
  toolCall: ToolCall;
  status: ToolStatus;
  parsedArgs: any;
  processedArgs?: Record<string, any>;
  output?: ContextItem[];
  /** Rules that would let this terminal command run without asking next time */
  rememberRules?: string[];
}

/**
 * One structured reasoning item, in OpenRouter's `reasoning_details` shape:
 * `reasoning.text` (with an optional `signature`), `reasoning.summary`, or
 * `reasoning.encrypted` (`data`). Signed and encrypted items must be sent
 * back unmodified.
 */
export interface ReasoningDetail {
  type?: string;
  text?: string;
  summary?: string;
  signature?: string;
  data?: string;
  id?: string;
  index?: number;
  [key: string]: unknown;
}

export interface Reasoning {
  active: boolean;
  text: string;
  startAt: number;
  endAt?: number;
  /** Field the reasoning text arrived in, so it can be sent back the same way */
  textField?: "reasoning_content" | "reasoning";
  /** Structured reasoning (signatures, encrypted reasoning) to send back */
  details?: ReasoningDetail[];
}

export type RuleSource =
  | "default-chat"
  | "default-plan"
  | "default-agent"
  | "model-options-chat"
  | "model-options-plan"
  | "model-options-agent"
  | "rules-block"
  | "colocated-markdown"
  | "json-systemMessage"
  | ".continuerules"
  | "agentFile";

export interface RuleMetadata {
  name?: string;
  slug?: string;
  source: RuleSource;
  globs?: string | string[];
  regex?: string | string[];
  description?: string;
  sourceFile?: string;
  alwaysApply?: boolean;
  invokable?: boolean;
  /**
   * The name a colocated rules.md had before it was named by its path from the
   * workspace root. Lets the GUI keep the rule's saved on/off setting.
   */
  legacyName?: string;
}

export interface ChatHistoryItem<TState = ToolCallState> {
  message: ChatMessage;
  contextItems: ContextItemWithId[];
  editorState?: any;
  modifiers?: InputModifiers;
  /** Each model call's completion and usage. Sessions don't keep its prompt. */
  promptLogs?: (Omit<PromptLog, "prompt"> & { prompt?: never })[];
  toolCallStates?: TState[];
  isGatheringContext?: boolean;
  reasoning?: Reasoning;
  /**
   * The model menu's Thinking mode was Hidden when this reasoning streamed,
   * so its text isn't displayed (it's still kept and sent back)
   */
  thinkingHidden?: boolean;
  appliedRules?: RuleMetadata[];
  conversationSummary?: string;
  /** Undo snapshots of the turn this user message started. */
  checkpoint?: TurnCheckpoint;
}
