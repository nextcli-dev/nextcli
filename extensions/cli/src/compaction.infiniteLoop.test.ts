import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CompactionMode } from "./checkpoint/mode.js";
import { compactChatHistory } from "./compaction.js";
import { convertToUnifiedHistory } from "./conversion/messageConversion.js";
import { streamChatResponse } from "./stream/streamChatResponse.js";
import { useCompactionMode } from "./test-helpers/compaction-mode.js";

// Mock the dependencies
vi.mock("./stream/streamChatResponse.js", () => ({
  streamChatResponse: vi.fn(),
  // The next request's tools; none here
  requestTools: vi.fn(async () => []),
}));

vi.mock("./util/tokenizer.js", () => {
  const countChatHistoryTokens = vi.fn();
  const getModelContextLimit = vi.fn();
  const getModelMaxTokens = vi.fn(() => 1000);
  return {
    historySentToModel: (history: { message: { role: string } }[]) =>
      history.filter((item) => item.message.role !== "system"),
    countChatHistoryTokens,
    // The next request holds nothing but the summary here
    countTotalInputTokens: () => 0,
    getModelContextLimit,
    getModelMaxTokens,
    // The request's own check, on the counts each test sets
    validateContextLength: ({
      chatHistory,
      model,
      safetyBuffer = 0,
    }: {
      chatHistory: unknown[];
      model: unknown;
      safetyBuffer?: number;
    }) => ({
      isValid:
        countChatHistoryTokens(chatHistory, model) +
          getModelMaxTokens() +
          safetyBuffer <=
        getModelContextLimit(model),
      error: "over the limit",
    }),
  };
});

describe("compaction infinite loop prevention", () => {
  useCompactionMode(CompactionMode.Legacy);

  const mockModel: ModelConfig = {
    name: "test-model",
    provider: "test",
    model: "test-model",
    defaultCompletionOptions: {
      maxTokens: 1000,
      contextLength: 4000,
    },
  } as ModelConfig;

  const mockLlmApi = {} as BaseLlmApi;

  beforeEach(() => {
    vi.mocked(streamChatResponse).mockReset();
  });

  it("should not loop infinitely when pruning doesn't reduce history size", async () => {
    const { countChatHistoryTokens, getModelContextLimit } = await import(
      "./util/tokenizer.js"
    );
    const mockStreamResponse = vi.mocked(streamChatResponse);
    const mockCountTokens = vi.mocked(countChatHistoryTokens);
    const mockGetContextLimit = vi.mocked(getModelContextLimit);

    // Setup mocks
    mockGetContextLimit.mockReturnValue(4000);
    mockCountTokens.mockReturnValue(5000); // Always too big
    mockStreamResponse.mockImplementation(
      async (history, model, api, controller, callbacks) => {
        callbacks?.onContent?.("Summary");
        callbacks?.onContentComplete?.("Summary");
        return "Summary";
      },
    );

    // History that can't be pruned further (one request, nothing older)
    const history = convertToUnifiedHistory([
      { role: "user", content: "Hello" },
    ]);

    // This should not hang: it stops, and fails rather than summarize less
    // than the newest turn
    await expect(
      compactChatHistory(history, mockModel, mockLlmApi, {
        systemMessage: "",
        tools: [],
      }),
    ).rejects.toThrow("left as it is");
    expect(mockCountTokens).toHaveBeenCalled();
    expect(mockStreamResponse).not.toHaveBeenCalled();
  });

  it("should not loop infinitely with history ending in assistant message", async () => {
    const { countChatHistoryTokens, getModelContextLimit } = await import(
      "./util/tokenizer.js"
    );
    const mockStreamResponse = vi.mocked(streamChatResponse);
    const mockCountTokens = vi.mocked(countChatHistoryTokens);
    const mockGetContextLimit = vi.mocked(getModelContextLimit);

    // Setup mocks
    mockGetContextLimit.mockReturnValue(4000);
    mockCountTokens.mockReturnValue(5000); // Always too big
    mockStreamResponse.mockImplementation(
      async (history, model, api, controller, callbacks) => {
        callbacks?.onContent?.("Summary");
        callbacks?.onContentComplete?.("Summary");
        return "Summary";
      },
    );

    // History that ends with assistant - pruning won't change it
    const history = convertToUnifiedHistory([
      { role: "system", content: "System message" },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there" },
    ]);

    // This should not hang, and fails rather than summarize a cut-down turn
    await expect(
      compactChatHistory(history, mockModel, mockLlmApi, {
        systemMessage: "",
        tools: [],
      }),
    ).rejects.toThrow("left as it is");
  });

  it("should successfully prune when pruning actually reduces size", async () => {
    const { countChatHistoryTokens, getModelContextLimit } = await import(
      "./util/tokenizer.js"
    );
    const mockStreamResponse = vi.mocked(streamChatResponse);
    const mockCountTokens = vi.mocked(countChatHistoryTokens);
    const mockGetContextLimit = vi.mocked(getModelContextLimit);

    // Setup mocks
    mockGetContextLimit.mockReturnValue(4000);

    // Mock token counting to show reduction after pruning
    let callCount = 0;
    mockCountTokens.mockImplementation(() => {
      callCount++;
      if (callCount === 1) return 5000; // Initial too big
      if (callCount === 2) return 2000; // After pruning, fits (room: 2,900)
      return 2000; // Subsequent calls
    });

    mockStreamResponse.mockImplementation(
      async (history, model, api, controller, callbacks) => {
        callbacks?.onContent?.("Summary");
        callbacks?.onContentComplete?.("Summary");
        return "Summary";
      },
    );

    // History that can be successfully pruned
    const history = convertToUnifiedHistory([
      { role: "system", content: "System message" },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there" },
      { role: "user", content: "Another question" },
    ]);

    const result = await compactChatHistory(history, mockModel, mockLlmApi, {
      systemMessage: "",
      tools: [],
    });

    expect(result.compactedHistory).toBeDefined();
    // The function will call countTokens multiple times during the process
    expect(mockCountTokens).toHaveBeenCalled();
  });
});
