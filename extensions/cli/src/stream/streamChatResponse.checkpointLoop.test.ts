import { ModelConfig } from "@nextcli/config-yaml";
import {
  compactionPolicy,
  decide,
  DecisionKind,
  onFailed,
  Preparation,
} from "@nextcli/context";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetCompactionMode } from "../checkpoint/mode.js";
import {
  type CheckpointState,
  clearSessionCheckpointState,
  sessionCheckpointState,
} from "../checkpoint/state.js";
import { convertToUnifiedHistory } from "../conversion/messageConversion.js";

import {
  configureAgentLoopLimits,
  resetAgentLoopLimits,
} from "./agentLoopLimits.js";
import { getRequestTools } from "./handleToolCalls.js";
import {
  handleOverflowCompaction,
  handlePreApiCompaction,
} from "./streamChatResponse.compactionHelpers.js";
import { streamChatResponse } from "./streamChatResponse.js";

vi.mock("../compaction.js", () => ({
  compactChatHistory: vi.fn(),
  shouldAutoCompact: vi.fn(),
  getAutoCompactMessage: vi.fn(() => "Auto-compacting..."),
}));

vi.mock("../session.js", () => ({
  updateSessionHistory: vi.fn(),
  trackSessionUsage: vi.fn(),
  getSessionUsage: vi.fn(() => ({
    promptTokens: 0,
    completionTokens: 0,
    totalCost: 0,
  })),
}));

vi.mock("../util/tokenizer.js", () => ({
  historySentToModel: (history: { message: { role: string } }[]) =>
    history.filter((item) => item.message.role !== "system"),
  countChatHistoryItemTokens: vi.fn(() => 100),
  countTotalInputTokens: vi.fn(() => 1000),
  getModelMaxTokens: vi.fn(() => 16_384),
  getModelContextLimit: vi.fn(() => 64_000),
  validateContextLength: vi.fn(() => ({ isValid: true })),
  estimateOutputTokens: vi.fn(() => 0),
}));

vi.mock("../util/logger.js", () => ({
  logger: {
    trace: vi.fn(),
    verbose: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock("../services/index.js", () => ({
  services: {
    mcp: { getState: vi.fn(() => ({ tools: [] })) },
    systemMessage: {
      getSystemMessage: vi.fn(() => Promise.resolve("System message")),
    },
    toolPermissions: {
      getState: vi.fn(() => ({ currentMode: "enabled" })),
      isHeadless: vi.fn(() => true),
    },
    // The main session's run: it uses the session's checkpoint state
    chatHistory: {
      isReady: vi.fn(() => true),
      getHistory: vi.fn(() => []),
      setHistory: vi.fn(),
      addUserMessage: vi.fn(),
    },
  },
}));

vi.mock("./handleToolCalls.js", () => ({
  handleToolCalls: vi.fn(() => Promise.resolve(false)),
  getRequestTools: vi.fn(() => Promise.resolve([])),
}));

vi.mock("./streamChatResponse.compactionHelpers.js", () => ({
  handlePreApiCompaction: vi.fn((chatHistory) =>
    Promise.resolve({ chatHistory, wasCompacted: false }),
  ),
  handlePostToolValidation: vi.fn((_, chatHistory) =>
    Promise.resolve({ chatHistory, wasCompacted: false }),
  ),
  handleNormalAutoCompaction: vi.fn((chatHistory) =>
    Promise.resolve({ chatHistory, wasCompacted: false }),
  ),
  handleOverflowCompaction: vi.fn((chatHistory) =>
    Promise.resolve({ chatHistory, wasCompacted: false }),
  ),
}));

// Every call asks for a tool again, so the loop goes on to its turn limit
function toolCallChunk(): ChatCompletionChunk {
  return {
    id: "test",
    object: "chat.completion.chunk",
    created: Date.now(),
    model: "test-model",
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: `call_${Math.random()}`,
              type: "function",
              function: { name: "Read", arguments: '{"filepath":"a.ts"}' },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
}

describe("checkpoint compaction in the agent loop", () => {
  const model = {
    provider: "openai",
    name: "gpt-4",
    model: "gpt-4",
    defaultCompletionOptions: { contextLength: 64_000, maxTokens: 16_384 },
  } as unknown as ModelConfig;
  const policy = compactionPolicy({ window: 64_000, outputReserve: 16_384 });
  let modelCalls: number;
  let llmApi: BaseLlmApi;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps a test's own implementation
    vi.mocked(handlePreApiCompaction).mockImplementation(
      async (chatHistory) => ({
        chatHistory,
        wasCompacted: false,
      }),
    );
    process.env.NEXTCLI_COMPACTION = "checkpoint";
    resetCompactionMode();
    clearSessionCheckpointState();
    vi.mocked(getRequestTools).mockResolvedValue([
      {
        type: "function",
        function: { name: "Read", parameters: { type: "object" } },
      },
    ] as never);
    modelCalls = 0;
    llmApi = {
      chatCompletionStream: vi.fn().mockImplementation(async function* () {
        modelCalls++;
        yield toolCallChunk();
      }),
    } as unknown as BaseLlmApi;
  });

  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
    resetCompactionMode();
    resetAgentLoopLimits();
  });

  it("tries again three model calls after a failed compaction, not sooner", async () => {
    // Each pre-request check: what the engine decides for a request over the
    // threshold, and how many model calls were made before it
    const checks: { calls: number; kind: DecisionKind }[] = [];
    vi.mocked(handlePreApiCompaction).mockImplementation(
      async (chatHistory, options) => {
        const state = options.checkpoint as CheckpointState;
        const { kind } = decide(state.engine, {
          tokens: policy.threshold,
          foldable: policy.minFold,
          policy,
          preparation: Preparation.None,
          canPrepare: false,
        });
        checks.push({ calls: modelCalls, kind });
        // The first compaction fails
        if (checks.length === 1) {
          state.engine = onFailed(state.engine);
        }
        return { chatHistory, wasCompacted: false };
      },
    );
    configureAgentLoopLimits({ maxTurns: "6" });

    await streamChatResponse(
      convertToUnifiedHistory([{ role: "user", content: "Hello" }]),
      model,
      llmApi,
      new AbortController(),
    );

    // Failed before call 1; calls 1, 2 and 3 pass before the next attempt
    expect(checks.slice(0, 4)).toEqual([
      { calls: 0, kind: DecisionKind.Compact },
      { calls: 1, kind: DecisionKind.Blocked },
      { calls: 2, kind: DecisionKind.Blocked },
      { calls: 3, kind: DecisionKind.Compact },
    ]);
  });

  // The session's history service stays ready while a subagent runs: the
  // child is told apart by its run, not by the service
  it("gives a subagent's loop a checkpoint state of its own", async () => {
    const session = sessionCheckpointState();
    const engineBefore = session.engine;
    const seen: { checkpoint?: CheckpointState; ownHistory?: boolean }[] = [];
    vi.mocked(handlePreApiCompaction).mockImplementation(
      async (chatHistory, options) => {
        seen.push(options);
        return { chatHistory, wasCompacted: false };
      },
    );
    configureAgentLoopLimits({ maxTurns: "2" });

    await streamChatResponse(
      convertToUnifiedHistory([{ role: "user", content: "Read a.ts" }]),
      model,
      llmApi,
      new AbortController(),
      undefined,
      false,
      undefined,
      undefined,
      { systemMessage: "Child system" },
    );

    expect(seen.length).toBeGreaterThan(0);
    for (const options of seen) {
      expect(options.checkpoint).toBeDefined();
      expect(options.checkpoint).not.toBe(session);
      expect(options.ownHistory).toBe(true);
    }
    // The session's per-turn limits are its own
    expect(sessionCheckpointState()).toBe(session);
    expect(session.engine).toBe(engineBefore);
  });

  describe("when the provider finds a request too long", () => {
    const tooLong = () => {
      vi.mocked(llmApi.chatCompletionStream).mockImplementation(
        async function* () {
          modelCalls++;
          throw new Error(
            "This model's maximum context length is 8000 tokens. Please reduce the length of the messages.",
          );
        },
      );
    };
    const run = (abortController = new AbortController()) =>
      streamChatResponse(
        convertToUnifiedHistory([{ role: "user", content: "Hello" }]),
        model,
        llmApi,
        abortController,
      );

    it("ends the turn quietly when Escape stops the compaction", async () => {
      tooLong();
      vi.mocked(handleOverflowCompaction).mockImplementation(
        async (chatHistory, options) => {
          // Escape while the summary streams
          options.abortController?.abort();
          return { chatHistory, wasCompacted: false };
        },
      );

      await expect(run()).resolves.toBe("");
      expect(handleOverflowCompaction).toHaveBeenCalledTimes(1);
      expect(modelCalls).toBe(1);
    });

    it("never compacts in legacy mode: the provider's error ends the run", async () => {
      delete process.env.NEXTCLI_COMPACTION;
      resetCompactionMode();
      tooLong();

      await expect(run()).rejects.toThrow("Context length exceeded");
      expect(handleOverflowCompaction).not.toHaveBeenCalled();
    });
  });
});
