import type { Usage } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { SubagentDefinition } from "@nextcli/subagent";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.mjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  getLastResponseUsage,
  rememberResponseUsage,
} from "../context/lastUsage.js";
import { services } from "../services/index.js";
import type { ModelServiceState } from "../services/types.js";
import {
  AgentLoopBudget,
  configureAgentLoopLimits,
  resetAgentLoopLimits,
} from "../stream/agentLoopLimits.js";
import { handlePreApiCompaction } from "../stream/streamChatResponse.compactionHelpers.js";
import { streamChatResponse } from "../stream/streamChatResponse.js";
import { outputCapMessage } from "../stream/turnContinuation.js";

import { executeSubAgent } from "./executor.js";
import { noSubagentUsage } from "./usage.js";

// The real executor and agent loop; only the child's model is scripted, and
// its tool calls end without running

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

vi.mock("../services/index.js", () => ({
  services: {
    systemMessage: { getSubagentSystemMessage: vi.fn(async () => "BASE") },
    mcp: { getState: vi.fn(() => ({ tools: [] })) },
    toolPermissions: {
      getState: vi.fn(() => ({
        currentMode: "normal",
        permissions: { policies: [] },
      })),
      // As in the terminal UI, where the loop returns all the text it wrote
      isHeadless: vi.fn(() => false),
    },
    chatHistory: { isReady: vi.fn(() => true) },
  },
}));

vi.mock("../stream/handleToolCalls.js", () => ({
  handleToolCalls: vi.fn(() => Promise.resolve(false)),
  getRequestTools: vi.fn(async () => []),
}));

vi.mock("../stream/streamChatResponse.compactionHelpers.js", () => ({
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

type Delta = ChatCompletionChunk["choices"][0]["delta"];

/** One model call: what it writes, how it ends, and its usage */
interface Reply {
  delta: Delta;
  finishReason?: "stop" | "length" | "tool_calls";
  usage?: { prompt_tokens: number; completion_tokens: number };
}

const readCall: Delta = {
  tool_calls: [
    {
      index: 0,
      id: "call_read",
      type: "function",
      function: { name: "Read", arguments: '{"filepath":"a.ts"}' },
    },
  ],
};

const model = {
  provider: "openai",
  name: "reader",
  model: "gpt-4",
  defaultCompletionOptions: { contextLength: 100_000, maxTokens: 2048 },
} as unknown as ModelConfig;

let replies: Reply[];
const llmApi = {
  chatCompletionStream: vi.fn(async function* () {
    const reply = replies.shift();
    if (!reply) throw new Error("No reply scripted");
    yield {
      id: "test",
      object: "chat.completion.chunk" as const,
      created: 0,
      model: "gpt-4",
      choices: [
        {
          index: 0,
          delta: reply.delta,
          finish_reason: reply.finishReason ?? null,
        },
      ],
      ...(reply.usage && { usage: reply.usage }),
    };
  }),
} as unknown as BaseLlmApi;

const runChild = (
  narrowed: Partial<SubagentDefinition> = {},
  parentBudget?: AgentLoopBudget,
) =>
  executeSubAgent({
    definition: {
      name: "reader",
      description: "Reads",
      prompt: "",
      readonly: false,
      disallowedTools: [],
      source: "test",
      ...narrowed,
    },
    agent: { model, llmApi } as unknown as ModelServiceState,
    prompt: "Read a.ts",
    parentSessionId: "parent-session",
    usage: noSubagentUsage(),
    abortController: new AbortController(),
    parentBudget,
  });

describe("a subagent through the agent loop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    replies = [];
  });

  // The terminal UI's loop returns all the text the child wrote
  it("reports the child's last answer, without the text it wrote before", async () => {
    replies = [
      { delta: { content: "CHILD-NARRATION", ...readCall } },
      { delta: { content: "CHILD-ANSWER" }, finishReason: "stop" },
    ];

    const result = await runChild();

    expect(services.toolPermissions.isHeadless()).toBe(false);
    expect(result).toMatchObject({ success: true, response: "CHILD-ANSWER" });
  });

  it("makes a child's last call under its maxTurns its final answer", async () => {
    replies = [
      { delta: readCall },
      { delta: { content: "CHILD-PARTIAL" }, finishReason: "stop" },
    ];

    const result = await runChild({ maxTurns: 2 });

    expect(replies).toEqual([]);
    expect(result).toMatchObject({
      success: true,
      response: "CHILD-PARTIAL",
      limitReached: "turns",
    });
    const [lastRequest] = vi.mocked(llmApi.chatCompletionStream).mock.calls[1];
    expect(JSON.stringify(lastRequest.messages.at(-1))).toContain(
      "limit of 2 model calls (maxTurns)",
    );
  });

  it("keeps room for another child's answer only while that one runs", async () => {
    configureAgentLoopLimits({ maxTurns: "5" });
    try {
      const run = new AgentLoopBudget();
      run.nextTurn();
      const answer: Reply = { delta: { content: "A" }, finishReason: "stop" };
      replies = [answer, answer];

      // Calls 2 and 3 of 5: the run's answer is the only one still to come
      expect((await runChild({}, run)).limitReached).toBeUndefined();
      expect((await runChild({}, run)).limitReached).toBeUndefined();
    } finally {
      resetAgentLoopLimits();
    }
  });

  it("fails a child whose last reply was empty, even after earlier text", async () => {
    replies = [
      { delta: { content: "CHILD-NARRATION", ...readCall } },
      { delta: { content: "" }, finishReason: "stop" },
      // Asked once more for the answer
      { delta: { content: "" }, finishReason: "stop" },
    ];

    const result = await runChild();

    expect(result).toMatchObject({
      success: false,
      response: "",
      error: "The subagent ended without an answer.",
    });
  });

  // A compaction before the follow-up, or a background summary, ends a
  // call of its own after the child's
  it("says a child ran out of output tokens, though a summary ran after", async () => {
    replies = [
      {
        delta: { content: "" },
        finishReason: "length",
        usage: { prompt_tokens: 10, completion_tokens: 4096 },
      },
      // The summary
      { delta: { content: "a summary" }, finishReason: "stop" },
      // The follow-up that asks for the answer
      { delta: { content: "" }, finishReason: "stop" },
    ];
    vi.mocked(handlePreApiCompaction)
      .mockImplementationOnce(async (chatHistory) => ({
        chatHistory,
        wasCompacted: false,
      }))
      .mockImplementationOnce(async (chatHistory) => {
        await streamChatResponse(
          chatHistory,
          model,
          llmApi,
          new AbortController(),
          { onContent: () => {} },
          { isCompacting: true, summary: { systemMessage: "BASE", tools: [] } },
        );
        return { chatHistory, wasCompacted: false };
      });

    const result = await runChild();

    expect(replies).toEqual([]);
    // The process's last two calls are the summary and the follow-up
    expect(outputCapMessage()).toBeUndefined();
    expect(result).toMatchObject({ success: false, response: "" });
    expect(result.error).toContain("all its output tokens (4096)");
  });

  it("keeps the main session's last response usage through the child's calls", async () => {
    const parent: Usage = { promptTokens: 12, completionTokens: 4 };
    rememberResponseUsage(parent);
    replies = [
      {
        delta: { content: "CHILD-ANSWER" },
        finishReason: "stop",
        usage: { prompt_tokens: 900, completion_tokens: 50 },
      },
    ];

    await runChild();

    // The status bar and /context show the main session's request
    expect(getLastResponseUsage()).toEqual(parent);
  });

  // Children compact: the summary is part of what the child spent
  it("counts a summary of the child's history in the child's usage", async () => {
    replies = [
      // The summary
      {
        delta: { content: "a summary" },
        finishReason: "stop",
        usage: { prompt_tokens: 500, completion_tokens: 60 },
      },
      {
        delta: { content: "CHILD-ANSWER" },
        finishReason: "stop",
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      },
    ];
    // As the compaction request sends it: with the compacting run's budget
    vi.mocked(handlePreApiCompaction).mockImplementationOnce(
      async (chatHistory, compaction) => {
        await streamChatResponse(
          chatHistory,
          model,
          llmApi,
          new AbortController(),
          { onContent: () => {} },
          {
            isCompacting: true,
            summary: {
              systemMessage: "BASE",
              tools: [],
              runBudget: compaction.budget,
            },
          },
        );
        return { chatHistory, wasCompacted: false };
      },
    );

    const result = await runChild();

    expect(replies).toEqual([]);
    expect(result).toMatchObject({
      success: true,
      response: "CHILD-ANSWER",
      usage: { calls: 2, promptTokens: 600, completionTokens: 80 },
    });
  });
});
