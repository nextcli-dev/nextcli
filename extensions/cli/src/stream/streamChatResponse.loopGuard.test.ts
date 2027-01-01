import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { convertToUnifiedHistory } from "../conversion/messageConversion.js";
import { services } from "../services/index.js";
import { trackSessionUsage } from "../session.js";
import { countTotalInputTokens, getModelMaxTokens } from "../util/tokenizer.js";

import {
  AgentLoopBudget,
  AgentLoopLimitError,
  checkAgentLoopLimits,
  configureAgentLoopLimits,
  getLimitReached,
  resetAgentLoopLimits,
} from "./agentLoopLimits.js";
import { getRequestTools, handleToolCalls } from "./handleToolCalls.js";
import { handlePreApiCompaction } from "./streamChatResponse.compactionHelpers.js";
import { streamChatResponse } from "./streamChatResponse.js";

// The session's totals, from before the run: the limits must not read them
const sessionUsage = { promptTokens: 0, completionTokens: 0, totalCost: 0 };

vi.mock("../compaction.js", () => ({
  compactChatHistory: vi.fn(),
  shouldAutoCompact: vi.fn(),
  getAutoCompactMessage: vi.fn(() => "Auto-compacting..."),
}));

vi.mock("../session.js", () => ({
  updateSessionHistory: vi.fn(),
  trackSessionUsage: vi.fn(),
  getSessionUsage: vi.fn(() => ({ ...sessionUsage })),
}));

vi.mock("../util/tokenizer.js", () => ({
  historySentToModel: (history: { message: { role: string } }[]) =>
    history.filter((item) => item.message.role !== "system"),
  countChatHistoryItemTokens: vi.fn(() => 100),
  countTotalInputTokens: vi.fn(() => 1000),
  getModelMaxTokens: vi.fn(() => 100_000),
  validateContextLength: vi.fn(() => ({ isValid: true })),
  estimateOutputTokens: vi.fn(() => 0),
}));

vi.mock("../telemetry/telemetryService.js", () => ({
  telemetryService: {
    logApiRequest: vi.fn(),
    recordResponseTime: vi.fn(),
    recordTokenUsage: vi.fn(),
    recordCost: vi.fn(),
  },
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

const mcpState = vi.hoisted(() => ({ tools: [] as unknown[] }));

vi.mock("../services/index.js", () => ({
  services: {
    // One array: the request prefix rebuilds when the MCP tools change
    mcp: { getState: vi.fn(() => mcpState) },
    systemMessage: {
      getSystemMessage: vi.fn(() => Promise.resolve("System message")),
    },
    toolPermissions: {
      getState: vi.fn(() => ({ currentMode: "enabled" })),
      isHeadless: vi.fn(() => true),
    },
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
}));

// A model stuck in a loop: every response asks for the same tool again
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

// The wrap-up call has no tools, so the model answers instead
function contentChunk(
  text: string,
  finishReason: ChatCompletionChunk.Choice["finish_reason"] = null,
): ChatCompletionChunk {
  return {
    id: "test",
    object: "chat.completion.chunk",
    created: Date.now(),
    model: "test-model",
    choices: [
      {
        index: 0,
        delta: { content: text },
        finish_reason: finishReason,
      },
    ],
  };
}

// The provider's own count of the call, which the limits are checked against
function usageChunk(usage: {
  prompt_tokens: number;
  completion_tokens: number;
}): ChatCompletionChunk {
  return {
    ...contentChunk(""),
    choices: [],
    usage: {
      ...usage,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
    },
  };
}

const fakeTool = {
  type: "function",
  function: { name: "Read", parameters: { type: "object" } },
};

describe("streamChatResponse - agent loop limits", () => {
  const model = {
    provider: "openai",
    name: "gpt-4",
    model: "gpt-4",
    defaultCompletionOptions: { contextLength: 8192, maxTokens: 2048 },
  } as unknown as ModelConfig;
  let llmApi: BaseLlmApi;
  let modelCalls: number;
  let callsWithoutTools: number;
  let callUsage: Parameters<typeof usageChunk>[0];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(countTotalInputTokens).mockReturnValue(1000);
    vi.mocked(getModelMaxTokens).mockReturnValue(100_000);
    callUsage = { prompt_tokens: 900, completion_tokens: 100 };
    vi.mocked(getRequestTools).mockResolvedValue([fakeTool] as any);
    Object.assign(sessionUsage, {
      promptTokens: 0,
      completionTokens: 0,
      totalCost: 0,
    });
    modelCalls = 0;
    callsWithoutTools = 0;
    llmApi = {
      chatCompletionStream: vi.fn().mockImplementation(async function* (body: {
        tools?: unknown[];
      }) {
        modelCalls++;
        if (body.tools) {
          yield toolCallChunk();
        } else {
          callsWithoutTools++;
          yield contentChunk("Final answer");
        }
        yield usageChunk(callUsage);
      }),
    } as unknown as BaseLlmApi;
  });

  afterEach(() => {
    resetAgentLoopLimits();
  });

  const run = (runModel: ModelConfig = model) =>
    streamChatResponse(
      convertToUnifiedHistory([{ role: "user", content: "Hello" }]),
      runModel,
      llmApi,
      { signal: { aborted: false }, abort: vi.fn() } as any,
    );

  // $0.10 per million input tokens and $0.50 per million output tokens, so a
  // final answer (1000 prompt tokens, 16k output) costs about $0.008
  const cheapModel = {
    ...model,
    model: "gpt-6-luna",
  } as unknown as ModelConfig;
  const CENT_ON_CHEAP_MODEL = {
    prompt_tokens: 75_000,
    completion_tokens: 5_000,
  };

  const wrapUpPrompt = () =>
    vi.mocked(services.chatHistory.addUserMessage).mock.calls.at(-1)?.[0];

  it("makes the last allowed call a final answer without tools", async () => {
    configureAgentLoopLimits({ maxTurns: "3" });

    await expect(run()).resolves.toBe("Final answer");
    expect(modelCalls).toBe(3);
    expect(callsWithoutTools).toBe(1);
    expect(wrapUpPrompt()).toMatch(/--max-turns/);
    expect(wrapUpPrompt()).toMatch(/do not call any tools/);
    expect(getLimitReached()).toBe("turns");
  });

  it("wraps up before --max-time runs out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      configureAgentLoopLimits({ maxTime: "100" });
      const stream = vi
        .mocked(llmApi.chatCompletionStream)
        .getMockImplementation()!;
      vi.mocked(llmApi.chatCompletionStream).mockImplementation(
        (...args: Parameters<typeof stream>) => {
          // Each call takes 40 seconds
          vi.setSystemTime(Date.now() + 40_000);
          return stream(...args);
        },
      );

      // Before the third call 20 seconds are left: less than another
      // 40-second turn and the 10 seconds kept for the answer
      await expect(run()).resolves.toBe("Final answer");
      expect(modelCalls).toBe(3);
      expect(callsWithoutTools).toBe(1);
      expect(wrapUpPrompt()).toMatch(/--max-time/);
      expect(getLimitReached()).toBe("time");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at the default limit of 100 model calls", async () => {
    await expect(run()).resolves.toBe("Final answer");
    expect(modelCalls).toBe(100);
    expect(callsWithoutTools).toBe(1);
  });

  it("wraps up when the tokens left would not cover two more calls", async () => {
    configureAgentLoopLimits({ maxSessionTokens: "2500" });

    // After one call, 1500 tokens are left: less than twice the last call
    await expect(run()).resolves.toBe("Final answer");
    expect(modelCalls).toBe(2);
    expect(wrapUpPrompt()).toMatch(/--max-session-tokens/);
    expect(getLimitReached()).toBe("tokens");
  });

  it("wraps up before --max-cost is exceeded", async () => {
    configureAgentLoopLimits({ maxCost: "0.055" });
    callUsage = CENT_ON_CHEAP_MODEL;

    // After four calls, $0.015 is left: less than twice the last call
    await expect(run(cheapModel)).resolves.toBe("Final answer");
    expect(modelCalls).toBe(5);
    const costs = vi.mocked(trackSessionUsage).mock.calls.map(([cost]) => cost);
    expect(costs).toHaveLength(5);
    expect(costs.reduce((total, cost) => total + cost)).toBeCloseTo(0.05);
    expect(wrapUpPrompt()).toMatch(/--max-cost/);
    expect(getLimitReached()).toBe("cost");

    // Only the final answer has an output limit: the $0.015 left buys more
    // than the 16k tokens a final answer gets
    const calls = vi.mocked(llmApi.chatCompletionStream).mock.calls;
    expect(calls.at(-1)?.[0]).toMatchObject({ max_tokens: 16_000 });
    expect(calls[0][0]).not.toHaveProperty("max_tokens", 16_000);
  });

  it("answers at once when the limit can't cover more than a final answer", async () => {
    configureAgentLoopLimits({ maxCost: "0.5" });

    // On gpt-4 ($30/$60 per million) a 16k final answer costs about $0.99
    await expect(run()).resolves.toBe("Final answer");
    expect(modelCalls).toBe(1);
    expect(callsWithoutTools).toBe(1);

    // What $0.50 buys after a $0.03 prompt, at $60 per million output tokens
    const calls = vi.mocked(llmApi.chatCompletionStream).mock.calls;
    expect(calls[0][0]).toMatchObject({ max_tokens: 7833 });
  });

  it("turns thinking off for the final call only, on a model that can", async () => {
    // What nextcli-checks configures: OpenAI-compatible, pointed at OneProvider
    const deepseek = {
      provider: "openai",
      name: "checks",
      model: "deepseek-v4-pro",
      apiBase: "https://api.oneprovider.dev/v1",
      defaultCompletionOptions: { contextLength: 100_000, maxTokens: 2048 },
    } as unknown as ModelConfig;
    configureAgentLoopLimits({ maxTurns: "3" });

    await expect(run(deepseek)).resolves.toBe("Final answer");

    const calls = vi.mocked(llmApi.chatCompletionStream).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls[0][0]).not.toHaveProperty("thinking");
    expect(calls[1][0]).not.toHaveProperty("thinking");
    expect(calls[2][0]).toMatchObject({
      thinking: { type: "disabled" },
      reasoning_effort: "none",
    });
    expect(calls[1][0]).not.toHaveProperty("reasoning_effort");
    expect(calls[2][0].tools).toBeUndefined();
  });

  it("drops tool calls in the final answer", async () => {
    configureAgentLoopLimits({ maxTurns: "1" });
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        modelCalls++;
        yield contentChunk("Partial answer");
        yield toolCallChunk();
      } as any,
    );

    await expect(run()).resolves.toBe("Partial answer");
    expect(handleToolCalls).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handleToolCalls).mock.calls[0][0].toolCalls).toEqual([]);
  });

  describe("a compaction", () => {
    const compact = (runModel: ModelConfig = model) =>
      streamChatResponse(
        convertToUnifiedHistory([{ role: "user", content: "Summarize" }]),
        runModel,
        llmApi,
        { signal: { aborted: false }, abort: vi.fn() } as any,
        undefined,
        { isCompacting: true },
      );

    it("is one call with the turn's tools when it answers with text", async () => {
      vi.mocked(llmApi.chatCompletionStream).mockImplementation(
        async function* () {
          modelCalls++;
          yield contentChunk("Summary");
        } as any,
      );

      await expect(compact()).resolves.toBe("Summary");
      expect(modelCalls).toBe(1);
      const calls = vi.mocked(llmApi.chatCompletionStream).mock.calls;
      expect(calls[0][0].tools).toEqual([fakeTool]);
      // The summary isn't stored: its caller stores it once it passes the
      // next-request check
      expect(handleToolCalls).not.toHaveBeenCalled();
      expect(getLimitReached()).toBeUndefined();
    });

    // AI review run 43308492603: the summarizer kept reading files. A
    // tool-use reply is a lead-in and a tool call (review of #249).
    it("never runs a tool call, and asks again for a lead-in to one", async () => {
      vi.mocked(llmApi.chatCompletionStream).mockImplementation(
        async function* (body: { tools?: unknown[] }) {
          modelCalls++;
          if (body.tools) {
            yield contentChunk("I'll read the rest of the diff");
            yield toolCallChunk();
          } else {
            yield contentChunk("Summary");
          }
        } as any,
      );

      await expect(compact()).resolves.toBe("Summary");
      expect(modelCalls).toBe(2);
      expect(handleToolCalls).not.toHaveBeenCalled();
    });

    it("is paid for by the run it compacts", async () => {
      configureAgentLoopLimits({ maxCost: "1" });
      const runBudget = new AgentLoopBudget(() => 0);
      vi.mocked(llmApi.chatCompletionStream).mockImplementation(
        async function* () {
          yield contentChunk("Summary");
          yield usageChunk(CENT_ON_CHEAP_MODEL);
        } as any,
      );

      await expect(
        streamChatResponse(
          convertToUnifiedHistory([{ role: "user", content: "Summarize" }]),
          cheapModel,
          llmApi,
          { signal: { aborted: false }, abort: vi.fn() } as any,
          undefined,
          {
            isCompacting: true,
            summary: { systemMessage: "System", tools: [], runBudget },
          },
        ),
      ).resolves.toBe("Summary");

      expect(runBudget.costLeft()).toBeCloseTo(0.99);
    });

    describe("asks again only within the compacting run's limits", () => {
      // The compacting run has made `turns` calls, this turn's included
      const runAt = (turns: number) => {
        const runBudget = new AgentLoopBudget(() => 0);
        for (let turn = 0; turn < turns; turn++) {
          runBudget.nextTurn();
        }
        return runBudget;
      };
      const compactIn = (runBudget: AgentLoopBudget, runModel = model) =>
        streamChatResponse(
          convertToUnifiedHistory([{ role: "user", content: "Summarize" }]),
          runModel,
          llmApi,
          { signal: { aborted: false }, abort: vi.fn() } as any,
          undefined,
          {
            isCompacting: true,
            summary: {
              systemMessage: "System",
              tools: [fakeTool] as any,
              runBudget,
            },
          },
        );

      it("counts the second call as one of the run's calls", async () => {
        configureAgentLoopLimits({ maxTurns: "4" });
        const runBudget = runAt(2);

        await expect(compactIn(runBudget)).resolves.toBe("Final answer");
        expect(modelCalls).toBe(2);
        // The turn's own call was the 2nd; after the retry, the run's next
        // call is the 4th and last
        expect(runBudget.nextTurn()?.limit).toBe("turns");
      });

      it("doesn't when the turn's own call would then be the last", async () => {
        configureAgentLoopLimits({ maxTurns: "3" });

        await expect(compactIn(runAt(2))).rejects.toThrow(
          /tool call, and the run's limits leave no room to ask again/,
        );
        expect(modelCalls).toBe(1);
      });

      it.each([
        ["--max-cost", { maxCost: "1" }, { tokens: 0, cost: 0.95 }],
        [
          "--max-session-tokens",
          { maxSessionTokens: "100000" },
          { tokens: 98_000, cost: 0 },
        ],
      ])(
        "doesn't when the run is nearly out of %s",
        async (_, limits, used) => {
          // A second call of 3,000 tokens and a tenth of a cent
          vi.mocked(getModelMaxTokens).mockReturnValue(2_000);
          configureAgentLoopLimits(limits);
          await expect(compactIn(runAt(1), cheapModel)).resolves.toBe(
            "Final answer",
          );
          expect(modelCalls).toBe(2);

          const runBudget = runAt(1);
          await runBudget.measure(async (record) => record(used));
          await expect(compactIn(runBudget, cheapModel)).rejects.toThrow(
            /leave no room to ask again/,
          );
          expect(modelCalls).toBe(3);
        },
      );

      it("doesn't ask again for a cut-off summary written without thinking", async () => {
        vi.mocked(llmApi.chatCompletionStream).mockImplementation(
          async function* () {
            modelCalls++;
            yield contentChunk("The work so far: ", "length");
          } as any,
        );

        await expect(
          streamChatResponse(
            convertToUnifiedHistory([{ role: "user", content: "Summarize" }]),
            model,
            llmApi,
            { signal: { aborted: false }, abort: vi.fn() } as any,
            undefined,
            {
              isCompacting: true,
              summary: {
                systemMessage: "System",
                tools: [],
                thinkingOff: true,
                runBudget: runAt(1),
              },
            },
          ),
        ).rejects.toThrow(/cut off at its output limit.*maxTokens/);
        expect(modelCalls).toBe(1);
      });
    });

    it("keeps thinking on, and asks once more without tools or thinking for a summary that only calls tools", async () => {
      const deepseek = {
        provider: "openai",
        name: "checks",
        model: "deepseek-v4.1-flash",
        apiBase: "https://api.oneprovider.dev/v1",
        defaultCompletionOptions: { maxTokens: 2048 },
      } as unknown as ModelConfig;

      // The fake model calls a tool whenever it has tools
      await expect(compact(deepseek)).resolves.toBe("Final answer");
      const calls = vi.mocked(llmApi.chatCompletionStream).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][0]).not.toHaveProperty("thinking");
      expect(calls[0][0].tools).toEqual([fakeTool]);
      expect(calls[1][0]).toMatchObject({ thinking: { type: "disabled" } });
      expect(calls[1][0].tools).toBeUndefined();
      expect(handleToolCalls).not.toHaveBeenCalled();
    });
  });

  it("does not count usage from before the run (resumed sessions)", async () => {
    Object.assign(sessionUsage, {
      promptTokens: 1_000_000,
      completionTokens: 0,
      totalCost: 100,
    });
    configureAgentLoopLimits({ maxTurns: "2", maxSessionTokens: "5000" });

    await expect(run()).resolves.toBe("Final answer");
    expect(modelCalls).toBe(2);
    expect(getLimitReached()).toBe("turns");
  });

  it("does not spend another call when the previous one already passed the cost limit", async () => {
    configureAgentLoopLimits({ maxCost: "0.02" });
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        modelCalls++;
        yield toolCallChunk();
        // $0.03
        yield usageChunk({ prompt_tokens: 225_000, completion_tokens: 15_000 });
      } as any,
    );

    await expect(run(cheapModel)).rejects.toBeInstanceOf(AgentLoopLimitError);
    expect(modelCalls).toBe(1);
    expect(getLimitReached()).toBe("cost");
  });

  const runChild = (parentBudget: AgentLoopBudget) =>
    streamChatResponse(
      convertToUnifiedHistory([{ role: "user", content: "Task" }]),
      cheapModel,
      llmApi,
      { signal: { aborted: false }, abort: vi.fn() } as any,
      undefined,
      { child: { systemMessage: "Subagent", parentBudget } },
    );

  it("counts a call that died after its first chunk", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const runBudget = new AgentLoopBudget(() => 0);
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        yield contentChunk("The fi");
        yield usageChunk(CENT_ON_CHEAP_MODEL);
        throw Object.assign(new Error("Bad request"), { status: 400 });
      } as any,
    );

    await expect(runChild(runBudget)).rejects.toThrow("Bad request");

    expect(runBudget.costLeft()).toBeCloseTo(0.99);
  });

  it("doesn't start a subagent whose request doesn't fit beside another's", async () => {
    configureAgentLoopLimits({ maxSessionTokens: "100000" });
    vi.mocked(countTotalInputTokens).mockReturnValue(60_000);
    const answer = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        modelCalls++;
        started.resolve();
        await answer.promise;
        yield contentChunk("Report");
      } as any,
    );
    const runBudget = new AgentLoopBudget();

    const first = runChild(runBudget);
    await started.promise;
    await expect(runChild(runBudget)).rejects.toBeInstanceOf(
      AgentLoopLimitError,
    );
    answer.resolve();

    await expect(first).resolves.toBe("Report");
    expect(modelCalls).toBe(1);
  });

  it("gives back a subagent's room when its loop fails before the call", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const runBudget = new AgentLoopBudget(() => 0);
    vi.mocked(handlePreApiCompaction).mockImplementationOnce(async () => {
      // The call was let through, and its room is held
      expect(runBudget.costLeft()).toBeLessThan(1);
      throw new Error("compaction failed");
    });

    await expect(runChild(runBudget)).rejects.toThrow("compaction failed");

    expect(modelCalls).toBe(0);
    expect(runBudget.costLeft()).toBe(1);
  });

  it("reports no limit when the run finishes on its own", async () => {
    configureAgentLoopLimits({ maxTurns: "5" });
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        modelCalls++;
        yield contentChunk("Done");
      } as any,
    );

    await expect(run()).resolves.toBe("Done");
    expect(modelCalls).toBe(1);
    expect(getLimitReached()).toBeUndefined();
  });

  it("rejects invalid limit values", () => {
    expect(() => configureAgentLoopLimits({ maxTurns: "zero" })).toThrow(
      "--max-turns must be a positive number",
    );
  });
});

describe("checkAgentLoopLimits", () => {
  const cost = (dollars: number) => ({ tokens: 0, cost: dollars });
  const tokens = (count: number) => ({ tokens: count, cost: 0 });

  it("keeps 10% of the budget for the first call", () => {
    const limits = { maxTurns: 100, maxIdenticalToolCalls: 2, maxCostUsd: 1 };

    expect(
      checkAgentLoopLimits(limits, 2, cost(0.89), undefined),
    ).toBeUndefined();
    expect(checkAgentLoopLimits(limits, 2, cost(0.91), undefined)?.limit).toBe(
      "cost",
    );
  });

  it("keeps twice the last call when that is more", () => {
    const limits = { maxTurns: 100, maxIdenticalToolCalls: 2, maxCostUsd: 1 };

    expect(
      checkAgentLoopLimits(limits, 2, cost(0.5), cost(0.2)),
    ).toBeUndefined();
    expect(checkAgentLoopLimits(limits, 2, cost(0.5), cost(0.3))?.limit).toBe(
      "cost",
    );
  });

  it("wraps up on the last allowed turn and stops after it", () => {
    const limits = { maxTurns: 3, maxIdenticalToolCalls: 2 };

    expect(checkAgentLoopLimits(limits, 2, cost(0), undefined)).toBeUndefined();
    expect(checkAgentLoopLimits(limits, 3, cost(0), undefined)).toEqual({
      limit: "turns",
      description: expect.stringMatching(/--max-turns/),
    });
    expect(checkAgentLoopLimits(limits, 4, cost(0), undefined)?.stop).toBe(
      true,
    );
  });

  it("wraps up when tokens left are under the reserve and stops when none are left", () => {
    const limits = {
      maxTurns: 100,
      maxIdenticalToolCalls: 2,
      maxSessionTokens: 1000,
    };

    expect(
      checkAgentLoopLimits(limits, 2, tokens(800), undefined),
    ).toBeUndefined();

    const wrapUp = checkAgentLoopLimits(limits, 2, tokens(800), tokens(150));
    expect(wrapUp?.limit).toBe("tokens");
    expect(wrapUp?.stop).toBeUndefined();

    const stop = checkAgentLoopLimits(limits, 2, tokens(1000), tokens(150));
    expect(stop?.limit).toBe("tokens");
    expect(stop?.stop).toBe(true);
  });

  it("stops when the cost limit is already spent", () => {
    const limits = { maxTurns: 100, maxIdenticalToolCalls: 2, maxCostUsd: 1 };

    const stop = checkAgentLoopLimits(limits, 2, cost(1), cost(0.2));
    expect(stop?.limit).toBe("cost");
    expect(stop?.stop).toBe(true);
  });
});
