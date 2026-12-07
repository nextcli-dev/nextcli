import { ModelConfig } from "@nextcli/config-yaml";
import { anchorRatio, MAX_ANCHOR_RATIO, TokenSource } from "@nextcli/context";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatHistoryItem } from "core/index.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  type CheckpointState,
  createCheckpointState,
  requestTokens,
} from "../checkpoint/state.js";
import { services } from "../services/index.js";
import { countTotalInputTokens } from "../util/tokenizer.js";

import { processStreamingResponse } from "./streamChatResponse.js";

// Mock services
vi.mock("../services/index.js", () => ({
  services: {
    systemMessage: {
      getSystemMessage: vi.fn(),
    },
    toolPermissions: {
      getState: vi.fn(() => ({ currentMode: "enabled" })),
      isHeadless: vi.fn(() => false),
    },
    chatHistory: {
      isReady: vi.fn(() => false),
    },
  },
}));

// Mock logger
vi.mock("../util/logger.js", () => ({
  logger: {
    trace: vi.fn(),
    verbose: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock tokenizer
vi.mock("../util/tokenizer.js", async () => {
  const actual = await vi.importActual("../util/tokenizer.js");
  return {
    ...actual,
    countChatHistoryTokens: vi.fn((history: ChatHistoryItem[]) => {
      // Simple mock: count based on content length
      return history.reduce((sum, item) => {
        const content =
          typeof item.message.content === "string"
            ? item.message.content
            : JSON.stringify(item.message.content);
        return sum + Math.ceil(content.length / 4); // ~4 chars per token
      }, 0);
    }),
  };
});

describe("streamChatResponse system message validation", () => {
  let mockLlmApi: BaseLlmApi;
  let abortController: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();

    mockLlmApi = {} as BaseLlmApi;
    abortController = new AbortController();
  });

  it("should validate system message is retrieved before validation", async () => {
    const model = {
      model: "test-model",
      defaultCompletionOptions: {
        contextLength: 1000,
        maxTokens: 100,
      },
    } as ModelConfig;

    // Mock system message
    const systemMessage = "System instructions";
    vi.mocked(services.systemMessage.getSystemMessage).mockResolvedValue(
      systemMessage,
    );

    // Small chat history
    const chatHistory: ChatHistoryItem[] = [
      {
        message: { role: "user", content: "test" },
        contextItems: [],
      },
    ];

    // Mock the streaming response to avoid actual API call
    const mockStream = {
      [Symbol.asyncIterator]: async function* () {
        yield {
          choices: [{ delta: { content: "test" } }],
        };
      },
    };
    mockLlmApi.chatCompletionStream = vi.fn().mockResolvedValue(mockStream);

    // Execute the function with systemMessage parameter
    await processStreamingResponse({
      chatHistory,
      model,
      llmApi: mockLlmApi,
      abortController,
      systemMessage,
    });

    // Verify the function uses the provided system message (no fetch needed)
    // The system message is now provided by the caller
    expect(services.systemMessage.getSystemMessage).not.toHaveBeenCalled();
  });

  it("sends exactly one system message when history holds TUI notices", async () => {
    const model = {
      model: "test-model",
      defaultCompletionOptions: { contextLength: 10_000, maxTokens: 100 },
    } as ModelConfig;
    const chatHistory: ChatHistoryItem[] = [
      {
        message: { role: "system", content: "Model switched" },
        contextItems: [],
      },
      { message: { role: "user", content: "hello" }, contextItems: [] },
      { message: { role: "assistant", content: "hi" }, contextItems: [] },
      {
        message: { role: "system", content: "Chat history compacted" },
        contextItems: [],
      },
      { message: { role: "user", content: "next" }, contextItems: [] },
    ];
    const mockStream = {
      [Symbol.asyncIterator]: async function* () {
        yield { choices: [{ delta: { content: "ok" } }] };
      },
    };
    mockLlmApi.chatCompletionStream = vi.fn().mockResolvedValue(mockStream);

    const result = await processStreamingResponse({
      chatHistory,
      model,
      llmApi: mockLlmApi,
      abortController,
      systemMessage: "System instructions",
    });

    expect(result.content).toBe("ok");
    const request = vi.mocked(mockLlmApi.chatCompletionStream).mock.calls[0][0];
    expect(request.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(request.messages[0].content).toBe("System instructions");
  });

  it("leaves the oldest turns out of a request that overflows, never the newest", async () => {
    const model = {
      model: "test-model",
      defaultCompletionOptions: { contextLength: 1000, maxTokens: 100 },
    } as ModelConfig;
    const chatHistory: ChatHistoryItem[] = [
      // About 950 tokens: the request can't hold it
      {
        message: { role: "user", content: " hello".repeat(950) },
        contextItems: [],
      },
      { message: { role: "assistant", content: "done" }, contextItems: [] },
      {
        message: { role: "user", content: "newest question" },
        contextItems: [],
      },
    ];
    const mockStream = {
      [Symbol.asyncIterator]: async function* () {
        yield { choices: [{ delta: { content: "ok" } }] };
      },
    };
    mockLlmApi.chatCompletionStream = vi.fn().mockResolvedValue(mockStream);
    const onSystemMessage = vi.fn();

    await processStreamingResponse({
      chatHistory,
      model,
      llmApi: mockLlmApi,
      abortController,
      systemMessage: "System instructions",
      callbacks: { onSystemMessage },
    });

    const request = vi.mocked(mockLlmApi.chatCompletionStream).mock.calls[0][0];
    const contents = request.messages.map((m) => m.content);
    // The system prompt, then the newest request with the note in front
    expect(contents).toHaveLength(2);
    expect(contents[1]).toContain("2 earlier messages");
    expect(contents[1]).toMatch(/newest question$/);
    // The person sees it too
    expect(onSystemMessage).toHaveBeenCalledWith(
      expect.stringContaining("Context window full"),
    );
    // The caller's history keeps every message
    expect(chatHistory).toHaveLength(3);
  });

  it("fits a checkpoint run's request as the provider counts it, by the conversation's anchor", async () => {
    const model = {
      model: "test-model",
      defaultCompletionOptions: { contextLength: 1000, maxTokens: 100 },
    } as ModelConfig;
    // About 650 tokens by cn's estimate: a request fits, at half again it
    // doesn't
    const chatHistory: ChatHistoryItem[] = [
      {
        message: { role: "user", content: " hello".repeat(650) },
        contextItems: [],
      },
      { message: { role: "assistant", content: "done" }, contextItems: [] },
      {
        message: { role: "user", content: "newest question" },
        contextItems: [],
      },
    ];
    mockLlmApi.chatCompletionStream = vi.fn().mockImplementation(() => ({
      [Symbol.asyncIterator]: async function* () {
        yield { choices: [{ delta: { content: "ok" } }] };
      },
    }));
    const send = (checkpoint?: CheckpointState) =>
      processStreamingResponse({
        chatHistory,
        model,
        llmApi: mockLlmApi,
        abortController,
        systemMessage: "System instructions",
        checkpoint,
      });
    const sent = (call: number) =>
      vi.mocked(mockLlmApi.chatCompletionStream).mock.calls[call][0].messages;

    await send();
    // The provider counted half again at the conversation's anchor
    const anchored = createCheckpointState();
    anchored.anchor = {
      promptTokens: 1_500,
      estimate: 1_000,
      prefixKey: "",
      length: 0,
      key: "",
    };
    await send(anchored);

    expect(sent(0)).toHaveLength(4);
    expect(sent(1)).toHaveLength(2);
    expect(String(sent(1)[1].content)).toContain("2 earlier messages");
  });

  it("anchors a checkpoint run on cn's own estimate, so the ratio and the measured count hold from call to call", async () => {
    const model = {
      model: "test-model",
      defaultCompletionOptions: { contextLength: 100_000, maxTokens: 100 },
    } as ModelConfig;
    const chatHistory: ChatHistoryItem[] = [
      {
        message: { role: "user", content: " hello".repeat(400) },
        contextItems: [],
      },
    ];
    const request = {
      chatHistory,
      model,
      systemMessage: "System instructions",
      tools: undefined,
    };
    // The provider counts twice cn's estimate on every call
    const estimate = countTotalInputTokens(request);
    mockLlmApi.chatCompletionStream = vi.fn().mockImplementation(() => ({
      [Symbol.asyncIterator]: async function* () {
        yield { choices: [{ delta: { content: "ok" } }] };
        yield {
          choices: [],
          usage: { prompt_tokens: 2 * estimate, completion_tokens: 1 },
        };
      },
    }));
    const state = createCheckpointState();
    const send = () =>
      processStreamingResponse({
        ...request,
        llmApi: mockLlmApi,
        abortController,
        checkpoint: state,
      });

    await send();
    // The second call is fit with the first one's ratio
    await send();

    expect(state.anchor?.estimate).toBe(estimate);
    expect(anchorRatio(state.anchor)).toBe(MAX_ANCHOR_RATIO);
    // The next request counts from the provider's measured count
    const next = requestTokens(state, {
      ...request,
      chatHistory: [
        ...chatHistory,
        { message: { role: "assistant", content: "ok" }, contextItems: [] },
      ],
    });
    expect(next.source).toBe(TokenSource.Anchored);
    expect(next.tokens).toBeGreaterThan(2 * estimate);
  });

  it("sends a summary request whole or fails, never prunes it again", async () => {
    const model = {
      model: "test-model",
      defaultCompletionOptions: { contextLength: 1000, maxTokens: 100 },
    } as ModelConfig;
    // The newest turn is too long; the summary instruction comes after it
    const chatHistory: ChatHistoryItem[] = [
      { message: { role: "user", content: "the task" }, contextItems: [] },
      {
        message: { role: "assistant", content: " hello".repeat(950) },
        contextItems: [],
      },
      {
        message: { role: "user", content: "Please provide a concise summary" },
        contextItems: [],
      },
    ];
    mockLlmApi.chatCompletionStream = vi.fn();

    await expect(
      processStreamingResponse({
        chatHistory,
        model,
        llmApi: mockLlmApi,
        abortController,
        systemMessage: "System instructions",
        isCompacting: true,
      }),
    ).rejects.toThrow("Context length validation failed");
    // Not a summary of the instruction alone
    expect(mockLlmApi.chatCompletionStream).not.toHaveBeenCalled();
  });

  it("should pass validation when system message + history fits", async () => {
    const model = {
      model: "test-model",
      defaultCompletionOptions: {
        contextLength: 1000,
        maxTokens: 100,
      },
    } as ModelConfig;

    // Small system message (50 tokens worth)
    const smallSystemMessage = "x".repeat(200); // ~50 tokens

    // Small chat history (200 tokens worth)
    const chatHistory: ChatHistoryItem[] = [
      {
        message: { role: "user", content: "x".repeat(800) }, // ~200 tokens
        contextItems: [],
      },
    ];

    // Available: 1000 - 100 (maxTokens) - 100 (buffer) = 800 tokens
    // System: ~50 tokens
    // History: ~200 tokens
    // Total: ~250 tokens < 800 available
    // Should pass validation

    // Mock the streaming response to avoid actual API call
    const mockStream = {
      [Symbol.asyncIterator]: async function* () {
        yield {
          choices: [{ delta: { content: "test" } }],
        };
      },
    };

    mockLlmApi.chatCompletionStream = vi.fn().mockResolvedValue(mockStream);

    // This should not throw
    const result = await processStreamingResponse({
      chatHistory,
      model,
      llmApi: mockLlmApi,
      abortController,
      systemMessage: smallSystemMessage,
    });

    expect(result).toBeDefined();
    // System message is now provided by caller, not fetched
    expect(services.systemMessage.getSystemMessage).not.toHaveBeenCalled();
  });

  it("should use safety buffer in validation", async () => {
    const model = {
      model: "test-model",
      defaultCompletionOptions: {
        contextLength: 1000,
        maxTokens: 100,
      },
    } as ModelConfig;

    // System message + history that's exactly at limit without buffer
    // but fails with buffer
    const systemMessage = "x".repeat(800); // ~200 tokens

    const chatHistory: ChatHistoryItem[] = [
      {
        message: { role: "user", content: "x".repeat(2400) }, // ~600 tokens
        contextItems: [],
      },
    ];

    // Available without buffer: 1000 - 100 = 900 tokens
    // Available with buffer: 1000 - 100 - 100 = 800 tokens
    // System: ~200 tokens
    // History: ~600 tokens
    // Total: ~800 tokens
    // Should exactly hit the limit with buffer and pass/prune

    await expect(
      processStreamingResponse({
        chatHistory,
        model,
        llmApi: mockLlmApi,
        abortController,
        systemMessage,
      }),
    ).rejects.toThrow(); // Will fail because we can't prune enough
  });
});
