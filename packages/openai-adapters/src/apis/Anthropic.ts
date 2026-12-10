import {
  ContentBlockParam,
  MessageCreateParams,
  MessageParam,
  RawContentBlockDeltaEvent,
  RawContentBlockStartEvent,
  RawMessageDeltaEvent,
  RawMessageStartEvent,
  RawMessageStreamEvent,
  Tool,
  ToolUseBlock,
} from "@anthropic-ai/sdk/resources";
import { streamSse } from "@nextcli/fetch";
import { OpenAI } from "openai/index";
import {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionContentPartRefusal,
  ChatCompletionContentPartText,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  Completion,
  CompletionCreateParamsNonStreaming,
  CompletionCreateParamsStreaming,
  CompletionUsage,
} from "openai/resources/index";
import { ChatCompletionCreateParams } from "openai/resources/index.js";
import { AnthropicConfig } from "../types.js";
import {
  chatChunk,
  chatChunkFromDelta,
  customFetch,
  usageChatChunk,
} from "../util.js";
import { EMPTY_CHAT_COMPLETION } from "../util/emptyChatCompletion.js";
import { safeParseArgs } from "../util/parseArgs.js";
import { extractBase64FromDataUrl } from "../util/url.js";
import {
  CACHING_STRATEGIES,
  DEFAULT_CACHING_STRATEGY,
} from "./AnthropicCachingStrategies.js";
import type { ThinkingMode } from "../modelControls.js";
import {
  type AnthropicThinking,
  anthropicControlParams,
  anthropicSamplingParams,
  anthropicThinkingBudget,
  anthropicThinkingOn,
  withAnthropicBetas,
} from "./anthropicControls.js";
import {
  addCacheControlToLastTwoUserMessages,
  countCacheBreakpoints,
  MAX_CACHE_BREAKPOINTS,
  anthropicFastMode,
  getAnthropicHeaders,
  getAnthropicMediaTypeFromDataUrl,
  openAiToolChoiceToAnthropicToolChoice,
  openaiToolToAnthropicTool,
} from "./AnthropicUtils.js";
import {
  BaseLlmApi,
  CreateRerankResponse,
  FimCreateParamsStreaming,
  RerankCreateParams,
} from "./base.js";

/**
 * Request fields beyond the OpenAI body that callers (the NextCLI CLI) set for
 * Claude models. They are read here and never sent to the API as is.
 */
export interface AnthropicReasoningControls {
  /** Thinking depth: low, medium, high, xhigh or max (clamped per model) */
  reasoning_effort?: string;
  /**
   * Thinking mode chosen in a model menu: off (no thinking tokens), hidden or
   * shown. Wins over nextcli_show_thinking
   */
  nextcli_thinking?: ThinkingMode;
  /** Ask for readable (summarized) thinking text instead of omitting it */
  nextcli_show_thinking?: boolean;
  /** Fast mode (`speed: "fast"`) on models that support it */
  nextcli_fast?: boolean;
  /** Thinking budget for models that use `thinking.budget_tokens` */
  nextcli_thinking_budget?: number;
  top_k?: number;
}

/** The request fields the controls are read from */
type ControlFields = Pick<ChatCompletionCreateParams, "model" | "max_tokens"> &
  AnthropicReasoningControls;

/** max_tokens for a request that sets none */
function defaultMaxTokens(model: string): number {
  return model.includes("haiku") ? 8192 : 32_000;
}

/** Thinking, effort and fast mode for the request (see anthropicControlParams) */
function requestControls(fields: ControlFields, maxTokens: number) {
  return anthropicControlParams({
    model: fields.model,
    effort: fields.reasoning_effort,
    thinking: fields.nextcli_thinking,
    showThinking: fields.nextcli_show_thinking,
    budgetTokens: fields.nextcli_thinking_budget,
    fast: fields.nextcli_fast,
    maxTokens,
  });
}

/**
 * The thinking budget a request with these fields reserves inside its
 * max_tokens, as this adapter sends it: a summary call that keeps the turn's
 * budget, and so the turn's cached messages, needs this much on top of its
 * answer's room
 */
export function anthropicRequestThinkingBudget(fields: ControlFields): number {
  return anthropicThinkingBudget(
    requestControls(fields, fields.max_tokens ?? defaultMaxTokens(fields.model))
      .thinking,
  );
}

type AnthropicRequestBody = Omit<MessageCreateParams, "thinking"> & {
  thinking?: AnthropicThinking;
  output_config?: { effort: string };
  speed?: "fast";
};

interface ReasoningDetailParam {
  type?: string;
  text?: string;
  signature?: string;
  data?: string;
}

/**
 * Anthropic reports uncached input tokens apart from cache reads and writes.
 * Like every adapter, this one reports `prompt_tokens` as all input tokens,
 * cached ones included, with the cache reads and writes given as parts of it
 * in `prompt_tokens_details`.
 */
export function promptTokensWithCache(
  usage: Record<string, number | null | undefined> | undefined,
): number {
  return (
    (usage?.input_tokens ?? 0) +
    (usage?.cache_read_input_tokens ?? 0) +
    (usage?.cache_creation_input_tokens ?? 0)
  );
}

/**
 * The OpenAI finish reason for Claude's stop_reason. The CLI reads "length"
 * to say a reply ran out of output tokens, and "tool_calls" ends a turn
 * that calls tools.
 */
export function anthropicFinishReason(
  stopReason: string | null | undefined,
): "stop" | "length" | "tool_calls" | "content_filter" {
  switch (stopReason) {
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      // end_turn, stop_sequence, pause_turn
      return "stop";
  }
}

export class AnthropicApi implements BaseLlmApi {
  apiBase: string = "https://api.anthropic.com/v1/";

  constructor(protected config: AnthropicConfig) {
    this.apiBase = config.apiBase ?? this.apiBase;
    if (!this.apiBase.endsWith("/")) {
      this.apiBase += "/";
    }
  }

  /** The Anthropic body with the caching strategy applied */
  public _convertBody(oaiBody: ChatCompletionCreateParams) {
    // Step 1: Convert to clean Anthropic body (no caching)
    const cleanBody = this._convertToCleanAnthropicBody(oaiBody);

    // Step 2: Apply caching strategy
    const strategy = this.config.cachingStrategy ?? DEFAULT_CACHING_STRATEGY;
    const result = CACHING_STRATEGIES[strategy](cleanBody);

    // Step 3: Cache last two user messages for conversation turn caching,
    // within the breakpoints the strategy left. Skip when caching is disabled
    if (strategy !== "none") {
      addCacheControlToLastTwoUserMessages(
        result.messages,
        MAX_CACHE_BREAKPOINTS - countCacheBreakpoints(result),
      );
    }

    return result;
  }

  /**
   * Older Claude models keep temperature, top_p and top_k. While thinking is
   * on they reject temperature and top_k and need a top_p of 0.95 to 1.
   * Claude 4.7 and newer reject all three (filterAnthropicSamplingParams).
   */
  private convertSamplingParams(
    oaiBody: ChatCompletionCreateParams & AnthropicReasoningControls,
    thinkingOn: boolean,
  ): Pick<MessageCreateParams, "temperature" | "top_p" | "top_k"> {
    const { temperature, topP, topK } = anthropicSamplingParams(
      oaiBody.model,
      {
        temperature: oaiBody.temperature ?? undefined,
        topP: oaiBody.top_p ?? undefined,
        topK: oaiBody.top_k ?? undefined,
      },
      thinkingOn,
    );
    return { temperature, top_p: topP, top_k: topK };
  }

  public _convertToCleanAnthropicBody(
    oaiBody: ChatCompletionCreateParams,
  ): MessageCreateParams {
    let stop = undefined;
    if (oaiBody.stop && Array.isArray(oaiBody.stop)) {
      stop = oaiBody.stop.filter((x) => x.trim() !== "");
    } else if (typeof oaiBody.stop === "string" && oaiBody.stop.trim() !== "") {
      stop = [oaiBody.stop];
    }

    const systemMessage = oaiBody.messages.find(
      (msg) => msg.role === "system",
    )?.content;

    // TODO support custom tools
    const functionTools = oaiBody.tools?.filter((t) => t.type === "function");
    let tools: Tool[] | undefined = undefined;

    if (
      oaiBody.tool_choice !== "none" &&
      functionTools &&
      functionTools.length > 0
    ) {
      if (
        typeof oaiBody.tool_choice !== "string" &&
        oaiBody.tool_choice?.type === "allowed_tools"
      ) {
        const allowedToolNames = new Set(
          oaiBody.tool_choice?.allowed_tools.tools.map(
            (tool) => tool["name"],
          ) ?? [],
        );
        const allowedTools = functionTools.filter((t) =>
          allowedToolNames.has(t.function.name),
        );
        tools = allowedTools.map(openaiToolToAnthropicTool);
      } else {
        tools = functionTools.map(openaiToolToAnthropicTool);
      }
    }

    const controls = oaiBody as ChatCompletionCreateParams &
      AnthropicReasoningControls;
    const params = requestControls(
      controls,
      oaiBody.max_tokens ?? defaultMaxTokens(oaiBody.model),
    );
    const thinking = params.thinking;
    let toolChoice = openAiToolChoiceToAnthropicToolChoice(
      oaiBody.tool_choice,
      oaiBody.model,
    );
    // Manual thinking only allows tool_choice auto or none
    if (
      thinking?.type === "enabled" &&
      (toolChoice?.type === "any" || toolChoice?.type === "tool")
    ) {
      toolChoice = { type: "auto" };
    }

    const anthropicBody: AnthropicRequestBody = {
      messages: this._convertMessages(
        oaiBody.messages.filter((msg) => msg.role !== "system"),
      ),
      system:
        typeof systemMessage === "string"
          ? [
              {
                type: "text",
                text: systemMessage,
              },
            ]
          : systemMessage,
      ...this.convertSamplingParams(controls, anthropicThinkingOn(thinking)),
      max_tokens: params.maxTokens, // max_tokens is required
      model: oaiBody.model,
      stop_sequences: stop,
      stream: oaiBody.stream ?? undefined,
      tools,
      tool_choice: toolChoice,
      ...(thinking && { thinking }),
      ...(params.outputConfig && { output_config: params.outputConfig }),
      ...(params.speed && { speed: params.speed }),
    };

    // The SDK types predate adaptive thinking, effort and speed
    return anthropicBody as MessageCreateParams;
  }

  private convertToolCallsToBlocks(
    toolCall: OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall,
  ): ToolUseBlock | undefined {
    const toolCallId = toolCall.id;
    const toolName = toolCall.function?.name;
    if (toolCallId && toolName) {
      return {
        type: "tool_use",
        id: toolCallId,
        name: toolName,
        input: safeParseArgs(
          toolCall.function.arguments,
          `${toolName} ${toolCallId}`,
        ),
      };
    }
  }

  // 1. ignores empty content
  // 2. converts string content to text parts
  // 3. converts text and refusal parts to text blocks
  // 4. converts image parts to image blocks
  private convertMessageContentToBlocks(
    content:
      | string
      | OpenAI.Chat.Completions.ChatCompletionContentPart[]
      | (ChatCompletionContentPartText | ChatCompletionContentPartRefusal)[],
  ): ContentBlockParam[] {
    const blocks: ContentBlockParam[] = [];
    if (typeof content === "string") {
      if (content) {
        blocks.push({
          type: "text",
          text: content,
        });
      }
    } else {
      const supportedParts = content.filter(
        (p) =>
          p.type === "text" || p.type === "image_url" || p.type === "refusal",
      );
      for (const part of supportedParts) {
        if (part.type === "image_url") {
          const dataUrl = part.image_url.url;
          if (dataUrl?.startsWith("data:")) {
            const base64Data = extractBase64FromDataUrl(dataUrl);
            if (base64Data) {
              blocks.push({
                type: "image",
                source: {
                  type: "base64",
                  media_type: getAnthropicMediaTypeFromDataUrl(dataUrl),
                  data: base64Data,
                },
              });
            } else {
              console.warn(
                "Anthropic: skipping image with invalid data URL format",
                dataUrl,
              );
            }
          }
        } else {
          const text = part.type === "text" ? part.text : part.refusal;
          if (text) {
            blocks.push({
              type: "text",
              text,
            });
          }
        }
      }
    }
    return blocks;
  }

  private getContentBlocksFromChatMessage(
    message: OpenAI.Chat.Completions.ChatCompletionMessageParam,
  ): ContentBlockParam[] {
    switch (message.role) {
      // One tool message = one tool_result block
      case "tool":
        return [
          {
            type: "tool_result",
            tool_use_id: message.tool_call_id,
            content: message.content,
          },
        ];
      case "user":
        return this.convertMessageContentToBlocks(message.content);
      case "assistant":
        const blocks: ContentBlockParam[] = [
          // Thinking blocks go first, unmodified, so they verify (#12246)
          ...this.convertReasoningDetailsToBlocks(
            (message as { reasoning_details?: unknown }).reasoning_details,
          ),
          ...(message.content
            ? this.convertMessageContentToBlocks(message.content)
            : []),
        ];
        // If any tool calls are present, always put them last
        // Loses order vs what was originally sent, but they typically come last
        for (const toolCall of message.tool_calls ?? []) {
          if (toolCall.type !== "function") {
            // TODO support custom tool calls
            continue;
          }
          const block = this.convertToolCallsToBlocks(toolCall);
          if (block) {
            blocks.push(block);
          }
        }
        return blocks;
      // system, etc.
      default:
        return [];
    }
  }

  /**
   * Turns `reasoning_details` sent back on an assistant message into the
   * thinking blocks Claude produced: `reasoning.text` items with a signature
   * become `thinking` blocks, `reasoning.encrypted` items become
   * `redacted_thinking` blocks. Unsigned items can't be verified and are
   * dropped.
   */
  private convertReasoningDetailsToBlocks(
    details: unknown,
  ): ContentBlockParam[] {
    if (!Array.isArray(details)) {
      return [];
    }
    const blocks: ContentBlockParam[] = [];
    for (const detail of details as ReasoningDetailParam[]) {
      if (detail?.type === "reasoning.text" && detail.signature) {
        blocks.push({
          type: "thinking",
          thinking: detail.text ?? "",
          signature: detail.signature,
        } as ContentBlockParam);
      } else if (detail?.type === "reasoning.encrypted" && detail.data) {
        blocks.push({
          type: "redacted_thinking",
          data: detail.data,
        } as ContentBlockParam);
      }
    }
    return blocks;
  }

  private _convertMessages(
    msgs: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  ): MessageParam[] {
    const nonSystemMessages = msgs.filter((m) => m.role !== "system");

    const convertedMessages: MessageParam[] = [];
    let currentRole: "user" | "assistant" | undefined = undefined;
    let currentParts: ContentBlockParam[] = [];

    const flushCurrentMessage = () => {
      if (currentRole && currentParts.length > 0) {
        convertedMessages.push({
          role: currentRole,
          content: currentParts,
        });
        currentParts = [];
      }
    };

    for (const message of nonSystemMessages) {
      const newRole =
        message.role === "user" || message.role === "tool"
          ? "user"
          : "assistant";
      if (currentRole !== newRole) {
        flushCurrentMessage();
        currentRole = newRole;
      }
      currentParts.push(...this.getContentBlocksFromChatMessage(message));
    }
    flushCurrentMessage();

    return convertedMessages;
  }

  async chatCompletionNonStream(
    body: ChatCompletionCreateParamsNonStreaming,
    signal: AbortSignal,
  ): Promise<ChatCompletion> {
    const response = await customFetch(this.config.requestOptions)(
      new URL("messages", this.apiBase),
      {
        method: "POST",
        headers: this.getHeaders(body),
        body: JSON.stringify(this._convertBody(body)),
        signal,
      },
    );

    if (response.status === 499) {
      return EMPTY_CHAT_COMPLETION;
    }

    const completion = await response.json();
    const reasoning = this.reasoningFromContentBlocks(completion.content);

    const usage: Record<string, number> | undefined = completion.usage;
    return {
      id: completion.id,
      object: "chat.completion",
      model: body.model,
      created: Math.floor(Date.now() / 1000),
      usage: {
        total_tokens:
          promptTokensWithCache(usage) + (usage?.output_tokens ?? 0),
        completion_tokens: usage?.output_tokens ?? 0,
        prompt_tokens: promptTokensWithCache(usage),
        prompt_tokens_details: {
          cached_tokens: usage?.cache_read_input_tokens ?? 0,
          cache_read_tokens: usage?.cache_read_input_tokens ?? 0,
          cache_write_tokens: usage?.cache_creation_input_tokens ?? 0,
        } as any,
      },
      choices: [
        {
          logprobs: null,
          finish_reason: anthropicFinishReason(completion.stop_reason),
          message: {
            role: "assistant",
            // Newer models often put an (empty) thinking block first
            content: completion.content
              .filter((block: any) => block.type === "text")
              .map((block: any) => block.text)
              .join(""),
            refusal: null,
            ...reasoning,
          },
          index: 0,
        },
      ],
    };
  }

  // This is split off so e.g. VertexAI can use it
  async *handleStreamResponse(response: any, model: string) {
    let lastToolUseId: string | undefined;
    let lastToolUseName: string | undefined;
    let stopReason: string | null | undefined;

    const usage: CompletionUsage = {
      completion_tokens: 0,
      prompt_tokens: 0,
      total_tokens: 0,
    };
    for await (const event of streamSse(response)) {
      // https://docs.anthropic.com/en/api/messages-streaming#event-types
      const rawEvent = event as RawMessageStreamEvent;
      switch (rawEvent.type) {
        case "content_block_start":
          const blockStartEvent = rawEvent as RawContentBlockStartEvent;
          if (blockStartEvent.content_block.type === "tool_use") {
            lastToolUseId = blockStartEvent.content_block.id;
            lastToolUseName = blockStartEvent.content_block.name;
          } else if (
            (blockStartEvent.content_block.type as string) ===
            "redacted_thinking"
          ) {
            yield chatChunkFromDelta({
              model,
              finish_reason: null,
              delta: {
                reasoning_details: [
                  {
                    type: "reasoning.encrypted",
                    data: (blockStartEvent.content_block as { data?: string })
                      .data,
                    index: blockStartEvent.index,
                  },
                ],
              } as ChatCompletionChunk.Choice.Delta,
            });
          }
          break;
        case "message_start":
          const startEvent = rawEvent as RawMessageStartEvent;
          usage.prompt_tokens = promptTokensWithCache(
            startEvent.message.usage as unknown as
              | Record<string, number>
              | undefined,
          );
          usage.prompt_tokens_details = {
            cache_write_tokens:
              startEvent.message.usage?.cache_creation_input_tokens ?? 0,
            cache_read_tokens:
              startEvent.message.usage?.cache_read_input_tokens ?? 0,
            cached_tokens:
              startEvent.message.usage?.cache_read_input_tokens ?? 0,
          } as any;
          break;
        case "message_delta":
          const deltaEvent = rawEvent as RawMessageDeltaEvent;
          usage.completion_tokens = deltaEvent.usage?.output_tokens ?? 0;
          stopReason = deltaEvent.delta?.stop_reason ?? stopReason;
          break;
        case "content_block_delta":
          // https://docs.anthropic.com/en/api/messages-streaming#delta-types
          const blockDeltaEvent = rawEvent as RawContentBlockDeltaEvent;
          const reasoningDelta = this.reasoningFromDelta(blockDeltaEvent);
          if (reasoningDelta) {
            yield chatChunkFromDelta({
              model,
              delta: reasoningDelta,
              finish_reason: null,
            });
            break;
          }
          switch (blockDeltaEvent.delta.type) {
            case "text_delta":
              yield chatChunk({
                content: blockDeltaEvent.delta.text,
                model,
                finish_reason: null,
              });
              break;
            case "input_json_delta":
              if (!lastToolUseId || !lastToolUseName) {
                throw new Error("No tool use found");
              }
              yield chatChunkFromDelta({
                model,
                finish_reason: null,
                delta: {
                  tool_calls: [
                    {
                      id: lastToolUseId,
                      type: "function",
                      index: 0,
                      function: {
                        name: lastToolUseName,
                        arguments: blockDeltaEvent.delta.partial_json,
                      },
                    },
                  ],
                },
              });
              break;
          }
          break;
        case "content_block_stop":
          lastToolUseId = undefined;
          lastToolUseName = undefined;
          break;
        default:
          break;
      }
    }

    // The reason comes once, at the end, as OpenAI streams it
    yield chatChunkFromDelta({
      model,
      delta: {},
      finish_reason: anthropicFinishReason(stopReason),
    });
    yield usageChatChunk({
      model,
      usage: {
        ...usage,
        total_tokens: usage.completion_tokens + usage.prompt_tokens,
      },
    });
  }

  /**
   * Thinking deltas become OpenAI-style reasoning: the text in `reasoning`,
   * and the block (with its signature) in `reasoning_details`, keyed by the
   * content block index so separate thinking blocks stay separate.
   */
  private reasoningFromDelta(
    event: RawContentBlockDeltaEvent,
  ): ChatCompletionChunk.Choice.Delta | undefined {
    const delta = event.delta as {
      type: string;
      thinking?: string;
      signature?: string;
    };
    if (delta.type === "thinking_delta") {
      if (!delta.thinking) {
        return undefined;
      }
      return {
        reasoning: delta.thinking,
        reasoning_details: [
          { type: "reasoning.text", text: delta.thinking, index: event.index },
        ],
      } as ChatCompletionChunk.Choice.Delta;
    }
    if (delta.type === "signature_delta" && delta.signature) {
      return {
        reasoning_details: [
          {
            type: "reasoning.text",
            signature: delta.signature,
            index: event.index,
          },
        ],
      } as ChatCompletionChunk.Choice.Delta;
    }
    return undefined;
  }

  /** The same reasoning fields, from a non-streamed response's blocks */
  private reasoningFromContentBlocks(content: unknown): {
    reasoning?: string;
    reasoning_details?: ReasoningDetailParam[];
  } {
    if (!Array.isArray(content)) {
      return {};
    }
    let text = "";
    const details: (ReasoningDetailParam & { index: number })[] = [];
    content.forEach((block: any, index: number) => {
      if (block?.type === "thinking") {
        text += block.thinking ?? "";
        details.push({
          type: "reasoning.text",
          text: block.thinking ?? "",
          signature: block.signature,
          index,
        });
      } else if (block?.type === "redacted_thinking") {
        details.push({ type: "reasoning.encrypted", data: block.data, index });
      }
    });
    return {
      ...(text && { reasoning: text }),
      ...(details.length > 0 && { reasoning_details: details }),
    };
  }

  async *chatCompletionStream(
    body: ChatCompletionCreateParamsStreaming,
    signal: AbortSignal,
  ): AsyncGenerator<ChatCompletionChunk> {
    const response = await customFetch(this.config.requestOptions)(
      new URL("messages", this.apiBase),
      {
        method: "POST",
        headers: this.getHeaders(body),
        body: JSON.stringify(this._convertBody(body)),
        signal,
      },
    );
    yield* this.handleStreamResponse(response, body.model);
  }

  private getHeaders(
    body?: ChatCompletionCreateParams,
  ): Record<string, string> {
    const enableCaching = this.config?.cachingStrategy !== "none";
    const headers = getAnthropicHeaders(
      this.config.apiKey,
      enableCaching,
      this.apiBase,
    );
    // Fast mode on Opus 5 and Opus 4.8 is a research preview behind a beta
    const controls = body as AnthropicReasoningControls | undefined;
    if (controls?.nextcli_fast && anthropicFastMode(body?.model) === "beta") {
      const betas = anthropicControlParams({
        model: body!.model,
        fast: true,
        maxTokens: 0,
      }).betas;
      const header = withAnthropicBetas(headers["anthropic-beta"], betas);
      if (header) headers["anthropic-beta"] = header;
    }
    return headers;
  }

  async completionNonStream(
    body: CompletionCreateParamsNonStreaming,
    signal: AbortSignal,
  ): Promise<Completion> {
    throw new Error("Method not implemented.");
  }
  async *completionStream(
    body: CompletionCreateParamsStreaming,
    signal: AbortSignal,
  ): AsyncGenerator<Completion> {
    throw new Error("Method not implemented.");
  }
  async *fimStream(
    body: FimCreateParamsStreaming,
    signal: AbortSignal,
  ): AsyncGenerator<ChatCompletionChunk> {
    throw new Error("Method not implemented.");
  }

  async embed(
    body: OpenAI.Embeddings.EmbeddingCreateParams,
  ): Promise<OpenAI.Embeddings.CreateEmbeddingResponse> {
    throw new Error("Method not implemented.");
  }

  async rerank(body: RerankCreateParams): Promise<CreateRerankResponse> {
    throw new Error("Method not implemented.");
  }

  list(): Promise<OpenAI.Models.Model[]> {
    throw new Error("Method not implemented.");
  }
}
