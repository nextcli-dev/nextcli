import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.mjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { convertToUnifiedHistory } from "../conversion/messageConversion.js";
import { services } from "../services/index.js";

import {
  AgentLoopBudget,
  configureAgentLoopLimits,
  getLimitReached,
  isWrapUpMessage,
  resetAgentLoopLimits,
} from "./agentLoopLimits.js";
import { getRequestTools, handleToolCalls } from "./handleToolCalls.js";
import type { ChildRun } from "./runHistory.js";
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

const permissionState = vi.hoisted(() => ({
  currentMode: "normal",
  permissions: { policies: [] as unknown[] },
}));
const mcpState = vi.hoisted(() => ({ tools: [] as unknown[] }));

vi.mock("../services/index.js", () => ({
  services: {
    systemMessage: { getSystemMessage: vi.fn() },
    mcp: { getState: vi.fn(() => ({ ...mcpState })) },
    toolPermissions: {
      getState: vi.fn(() => ({ ...permissionState })),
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
  getRequestTools: vi.fn(),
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

function chunk(delta: ChatCompletionChunk["choices"][0]["delta"]) {
  return {
    id: "test",
    object: "chat.completion.chunk" as const,
    created: 0,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: null }],
  };
}

const readCall = () =>
  chunk({
    tool_calls: [
      {
        index: 0,
        id: `call_${Math.random()}`,
        type: "function",
        function: { name: "Read", arguments: '{"filepath":"a.ts"}' },
      },
    ],
  });

describe("streamChatResponse - the request prefix of a turn", () => {
  const model = {
    provider: "openai",
    name: "gpt-4",
    model: "gpt-4",
    defaultCompletionOptions: { contextLength: 100_000, maxTokens: 2048 },
  } as unknown as ModelConfig;
  let requests: { system: unknown; tools: unknown }[];
  let sent: { role: string; content: unknown }[][];
  let builds: number;
  let onRequest: (call: number) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(permissionState, {
      currentMode: "normal",
      permissions: { policies: [] },
    });
    mcpState.tools = [];
    requests = [];
    sent = [];
    builds = 0;
    onRequest = () => {};
    // Each build differs, as when the agent edits AGENTS.md or adds a skill
    vi.mocked(services.systemMessage.getSystemMessage).mockImplementation(
      async () => `System v${++builds}`,
    );
    vi.mocked(getRequestTools).mockImplementation(async () => [
      {
        type: "function",
        function: { name: "Read", description: `Read v${builds}` },
      },
    ]);
  });

  // Three tool rounds, then an answer
  const llmApi = {
    chatCompletionStream: vi.fn(async function* (body: {
      messages: { role: string; content: unknown }[];
      tools?: unknown;
    }) {
      requests.push({ system: body.messages[0].content, tools: body.tools });
      sent.push(body.messages);
      onRequest(requests.length);
      yield requests.length < 4 ? readCall() : chunk({ content: "Done" });
    }),
  } as unknown as BaseLlmApi;

  const turn = (text: string) =>
    streamChatResponse(
      convertToUnifiedHistory([{ role: "user", content: text }]),
      model,
      llmApi,
      {
        signal: { aborted: false },
        abort: vi.fn(),
      } as unknown as AbortController,
    );

  it("sends the same system message and tools on every request of a turn", async () => {
    await turn("Fix the bug");

    expect(requests).toHaveLength(4);
    expect(new Set(requests.map((r) => r.system))).toEqual(
      new Set(["System v1"]),
    );
    expect(new Set(requests.map((r) => JSON.stringify(r.tools))).size).toBe(1);
    expect(services.systemMessage.getSystemMessage).toHaveBeenCalledTimes(1);
  });

  it("builds them again at the next user message", async () => {
    await turn("Fix the bug");
    requests = [];
    await turn("Now add a test");

    expect(requests[0].system).toBe("System v2");
    expect(JSON.stringify(requests[0].tools)).toContain("Read v2");
  });

  it("builds them again when the mode switches mid-turn", async () => {
    // Shift+Tab to plan mode while the second request streams
    onRequest = (call) => {
      if (call === 2) {
        permissionState.currentMode = "plan";
      }
    };
    await turn("Fix the bug");

    expect(requests.map((r) => r.system)).toEqual([
      "System v1",
      "System v1",
      "System v2",
      "System v2",
    ]);
    expect(services.systemMessage.getSystemMessage).toHaveBeenLastCalledWith(
      "plan",
    );
  });

  it("builds them again when the permission policies change mid-turn", async () => {
    onRequest = (call) => {
      if (call === 2) {
        permissionState.permissions = { policies: [{ tool: "Bash" }] };
      }
    };
    await turn("Fix the bug");

    expect(requests.map((r) => r.system)).toEqual([
      "System v1",
      "System v1",
      "System v2",
      "System v2",
    ]);
  });

  // A slow MCP server finishes connecting after the turn's first request.
  // Permissions don't change, but the tools offered do.
  it("builds them again when an MCP server connects mid-turn", async () => {
    onRequest = (call) => {
      if (call === 2) {
        mcpState.tools = [{ name: "github_search" }];
      }
    };
    await turn("Fix the bug");

    expect(requests.map((r) => r.system)).toEqual([
      "System v1",
      "System v1",
      "System v2",
      "System v2",
    ]);
    expect(JSON.stringify(requests[2].tools)).toContain("Read v2");
  });

  it("sends a compaction the turn's prefix as it is, without reading the files again", async () => {
    const turnTools = [
      { type: "function" as const, function: { name: "Read" } },
    ];
    const summary = streamChatResponse(
      convertToUnifiedHistory([{ role: "user", content: "Summarize" }]),
      model,
      llmApi,
      {
        signal: { aborted: false },
        abort: vi.fn(),
      } as unknown as AbortController,
      undefined,
      true,
      undefined,
      { systemMessage: "The turn's system message", tools: turnTools },
    );

    // The fake model calls a tool even without tools: no summary to keep
    await expect(summary).rejects.toThrow(/tool call/);
    expect(requests[0]).toEqual({
      system: "The turn's system message",
      tools: turnTools,
    });
    expect(services.systemMessage.getSystemMessage).not.toHaveBeenCalled();
    expect(getRequestTools).not.toHaveBeenCalled();
    // It answered with a tool call only: asked once more, without tools
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({
      system: "The turn's system message",
      tools: undefined,
    });
  });
  // A subagent's run: the executor no longer swaps the session's prompt or
  // marks its history service not ready while the child runs
  it("sends a subagent its own system message and history, not the session's", async () => {
    vi.mocked(services.chatHistory.getHistory).mockReturnValue(
      convertToUnifiedHistory([{ role: "user", content: "MAIN-TASK" }]),
    );

    await streamChatResponse(
      convertToUnifiedHistory([{ role: "user", content: "CHILD-TASK" }]),
      model,
      llmApi,
      {
        signal: { aborted: false },
        abort: vi.fn(),
      } as unknown as AbortController,
      undefined,
      false,
      undefined,
      undefined,
      { systemMessage: "Child system" },
    );

    expect(new Set(requests.map((r) => r.system))).toEqual(
      new Set(["Child system"]),
    );
    expect(services.systemMessage.getSystemMessage).not.toHaveBeenCalled();
    for (const messages of sent) {
      expect(JSON.stringify(messages)).toContain("CHILD-TASK");
      expect(JSON.stringify(messages)).not.toContain("MAIN-TASK");
    }
    // Its steps go to its own history too
    for (const [options] of vi.mocked(handleToolCalls).mock.calls) {
      expect(options.ownHistory).toBe(true);
    }
  });

  // A summary request is sent as it was fitted: its run's limit adds the
  // wrap-up to the request, never to the session (with a subagent's summary,
  // the main session's)
  it("keeps a summary request's wrap-up out of the session", async () => {
    configureAgentLoopLimits({ maxTurns: "1" });
    try {
      await streamChatResponse(
        convertToUnifiedHistory([{ role: "user", content: "Summarize" }]),
        model,
        llmApi,
        {
          signal: { aborted: false },
          abort: vi.fn(),
        } as unknown as AbortController,
        undefined,
        true,
        undefined,
        { systemMessage: "The turn's system message", tools: [] },
      ).catch(() => {});
    } finally {
      resetAgentLoopLimits();
    }

    expect(services.chatHistory.addUserMessage).not.toHaveBeenCalled();
    const last = sent[0].at(-1);
    expect(last?.role).toBe("user");
    expect(isWrapUpMessage(String(last?.content))).toBe(true);
    expect(JSON.stringify(sent[0])).toContain("Summarize");
  });

  it("records a subagent's answer and the history it went on with after a compaction", async () => {
    const given = convertToUnifiedHistory([
      { role: "user", content: "CHILD-TASK" },
    ]);
    const compacted = convertToUnifiedHistory([
      { role: "assistant", content: "SUMMARY" },
    ]);
    const { handlePreApiCompaction } = await import(
      "./streamChatResponse.compactionHelpers.js"
    );
    vi.mocked(handlePreApiCompaction).mockImplementationOnce(async () => ({
      chatHistory: compacted,
      wasCompacted: true,
    }));
    const child: ChildRun = { systemMessage: "Child system" };

    await streamChatResponse(
      given,
      model,
      llmApi,
      {
        signal: { aborted: false },
        abort: vi.fn(),
      } as unknown as AbortController,
      undefined,
      false,
      undefined,
      undefined,
      child,
    );

    // Three tool rounds, then the answer
    expect(child.answer).toBe("Done");
    expect(child.history).toBe(compacted);
  });

  // Its calls count with the run's: here the run made three, so the
  // child's first is its last, and call 5 is left for the run's answer
  it("ends a subagent's run at the run's limit, and says so", async () => {
    configureAgentLoopLimits({ maxTurns: "5" });
    try {
      const run = new AgentLoopBudget();
      for (let call = 1; call <= 3; call++) {
        run.nextTurn();
      }
      const child = { systemMessage: "Child system", parentBudget: run };

      await streamChatResponse(
        convertToUnifiedHistory([{ role: "user", content: "CHILD-TASK" }]),
        model,
        llmApi,
        {
          signal: { aborted: false },
          abort: vi.fn(),
        } as unknown as AbortController,
        undefined,
        false,
        undefined,
        undefined,
        child,
      );

      // One call, the wrap-up: no tools, and the run's limit doesn't end it
      expect(requests).toEqual([{ system: "Child system", tools: undefined }]);
      expect(child).toMatchObject({ limitReached: "turns" });
      expect(getLimitReached()).toBeUndefined();
      expect(run.nextTurn()).toMatchObject({ limit: "turns" });
      expect(run.nextTurn()?.stop).toBe(true);
    } finally {
      resetAgentLoopLimits();
    }
  });
});
