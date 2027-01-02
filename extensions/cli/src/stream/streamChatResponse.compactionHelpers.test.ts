import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CompactionMode, resetCompactionMode } from "../checkpoint/mode.js";
import { compactChatHistory } from "../compaction.js";
import { convertToUnifiedHistory } from "../conversion/messageConversion.js";
import { ChatHistoryService } from "../services/ChatHistoryService.js";
import { updateSessionHistory } from "../session.js";
import { stopSubagents, takeReports } from "../subagent/background.js";
import { startTestSubagent } from "../test-helpers/backgroundSubagent.js";
import { useCompactionMode } from "../test-helpers/compaction-mode.js";
import { ToolCall } from "../tools/index.js";

import {
  type CompactionHelperOptions,
  handleNormalAutoCompaction,
  handlePostToolValidation,
  handlePreApiCompaction,
} from "./streamChatResponse.compactionHelpers.js";
import { COMPACTION_NEXT_PROMPT } from "./turnContinuation.js";

// A history is over the limit while it holds this message. The summary that
// replaces it is under, so each check below decides from the history it gets.
const LONG = "a long tool result";

function isOverLimit(chatHistory: ChatHistoryItem[]): boolean {
  return chatHistory.some((item) => item.message.content === LONG);
}

const summary = convertToUnifiedHistory([
  { role: "assistant", content: "Summary" },
]);

vi.mock("../compaction.js", () => ({
  // The request's defaults, when the caller passes none
  currentSystemMessage: vi.fn(async () => "Current system message"),
  currentRequestTools: vi.fn(async () => []),
  compactionDoneMessage: vi.fn(() => "Chat history auto-compacted."),
  shouldAutoCompact: vi.fn(({ chatHistory }) => isOverLimit(chatHistory)),
  compactChatHistory: vi.fn(() =>
    Promise.resolve({
      compactedHistory: summary,
      compactionIndex: 0,
      compactionContent: "Summary",
    }),
  ),
  getAutoCompactMessage: vi.fn(() => "Compacting"),
  isCompactionAborted: (error: Error) => error?.name === "AbortError",
}));

vi.mock("../util/tokenizer.js", () => ({
  historySentToModel: (history: { message: { role: string } }[]) =>
    history.filter((item) => item.message.role !== "system"),
  validateContextLength: vi.fn(({ chatHistory }) =>
    isOverLimit(chatHistory)
      ? {
          isValid: false,
          inputTokens: 200_000,
          contextLimit: 100_000,
          error: "over the limit",
        }
      : { isValid: true, inputTokens: 10_000, contextLimit: 100_000 },
  ),
  countChatHistoryItemTokens: vi.fn(() => 10),
}));

vi.mock("../session.js", () => ({
  updateSessionHistory: vi.fn(),
  loadSessionById: vi.fn(),
}));

// No history service unless a test sets one
const historyService = vi.hoisted(() => ({
  current: undefined as ChatHistoryService | undefined,
}));

vi.mock("../services/index.js", () => ({
  services: {
    get chatHistory() {
      return historyService.current ?? { isReady: () => false };
    },
  },
}));

vi.mock("../util/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe("compaction helpers", () => {
  useCompactionMode(CompactionMode.Legacy);

  const longHistory = convertToUnifiedHistory([
    { role: "user", content: "Review the change" },
    { role: "user", content: LONG },
  ]);
  const shortHistory = convertToUnifiedHistory([
    { role: "user", content: "Review the change" },
  ]);
  const toolCalls = [
    { id: "1", name: "Read", arguments: {}, argumentsStr: "{}" },
  ] as unknown as ToolCall[];
  const options = (isCompacting: boolean) => ({
    model: { name: "m", model: "m", provider: "openai" } as ModelConfig,
    llmApi: {} as BaseLlmApi,
    isCompacting,
    isHeadless: true,
    systemMessage: "System message",
  });

  async function runBoth(
    chatHistory: ChatHistoryItem[],
    isCompacting: boolean,
  ) {
    return [
      await handlePostToolValidation(
        toolCalls,
        chatHistory,
        options(isCompacting),
      ),
      await handleNormalAutoCompaction(
        chatHistory,
        true,
        options(isCompacting),
      ),
    ];
  }

  // The summary, then the user turn the next call answers
  const summaryAndContinue: ChatHistoryItem[] = [
    ...summary,
    {
      message: { role: "user", content: COMPACTION_NEXT_PROMPT },
      contextItems: [],
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    historyService.current = undefined;
  });

  it("reports foreground compaction only while a summary runs, even on cancellation", async () => {
    const onCompacting = vi.fn();
    const run = { ...options(false), callbacks: { onCompacting } };
    await handlePreApiCompaction(shortHistory, run);
    expect(onCompacting).not.toHaveBeenCalled();
    await handlePreApiCompaction(longHistory, run);
    expect(onCompacting.mock.calls).toEqual([[true], [false]]);

    onCompacting.mockClear();
    vi.mocked(compactChatHistory).mockRejectedValueOnce(
      new DOMException("Stopped", "AbortError"),
    );
    await handleNormalAutoCompaction(longHistory, true, run);
    expect(onCompacting.mock.calls).toEqual([[true], [false]]);
  });

  it("adds no continue prompt after a checkpoint that kept the newest messages", async () => {
    const kept = convertToUnifiedHistory([
      { role: "user", content: "Review the change" },
    ]);
    const checkpoint = [
      {
        message: { role: "user" as const, content: "[Checkpoint] Summary" },
        contextItems: [],
        conversationSummary: "Summary",
      },
      ...kept,
    ];
    vi.mocked(compactChatHistory).mockResolvedValueOnce({
      compactedHistory: checkpoint,
      compactionIndex: 0,
      compactionContent: "Summary",
      omittedMessages: 0,
      shortenedOutputs: 0,
      checkpoint: { foldedMessages: 1, keptMessages: 1 },
    });

    const result = await handlePreApiCompaction(longHistory, options(false));

    // The model goes on from the kept message, unprompted
    expect(result).toEqual({ chatHistory: checkpoint, wasCompacted: true });
  });

  describe("while a background subagent runs", () => {
    const stillRunning = expect.stringMatching(
      /^Subagents that still run in the background:\n- subagent_\d+ \(reader\): Read the logs\n/,
    );
    const contents = (history: ChatHistoryItem[]) =>
      history.map((item) => item.message.content);

    beforeEach(() => {
      startTestSubagent({ task: "Read the logs" });
    });

    afterEach(async () => {
      await stopSubagents();
      takeReports();
    });

    it("say so after the summary, and size the summary for it", async () => {
      const { chatHistory } = await handlePreApiCompaction(
        longHistory,
        options(false),
      );

      expect(contents(chatHistory)).toEqual([
        "Summary",
        COMPACTION_NEXT_PROMPT,
        stillRunning,
      ]);
      const sized = vi.mocked(compactChatHistory).mock.calls[0][3]!;
      expect(contents(sized.followedBy!)).toEqual([
        COMPACTION_NEXT_PROMPT,
        stillRunning,
      ]);
    });

    it("say so after the messages a checkpoint kept", async () => {
      vi.mocked(compactChatHistory).mockResolvedValueOnce({
        compactedHistory: [...summary, ...shortHistory],
        compactionIndex: 0,
        compactionContent: "Summary",
        omittedMessages: 0,
        shortenedOutputs: 0,
        checkpoint: { foldedMessages: 1, keptMessages: 1 },
      });

      const { chatHistory } = await handlePreApiCompaction(
        longHistory,
        options(false),
      );

      expect(contents(chatHistory)).toEqual([
        "Summary",
        "Review the change",
        stillRunning,
      ]);
    });

    it("don't tell another subagent about it", async () => {
      const { chatHistory } = await handlePreApiCompaction(longHistory, {
        ...options(false),
        ownHistory: true,
      });

      expect(contents(chatHistory)).toEqual([
        "Summary",
        COMPACTION_NEXT_PROMPT,
      ]);
    });
  });

  it("do not compact inside a compaction, even over the limit", async () => {
    for (const result of await runBoth(longHistory, true)) {
      expect(result).toEqual({ chatHistory: longHistory, wasCompacted: false });
    }
    expect(compactChatHistory).not.toHaveBeenCalled();
  });

  it("compact a normal turn over the limit into the summary and a user turn", async () => {
    // A run calling tools needs a user turn to answer: after the summary
    // alone, AI review run 43834678832 kept reading files and never answered
    for (const result of await runBoth(longHistory, false)) {
      expect(result).toEqual({
        chatHistory: summaryAndContinue,
        wasCompacted: true,
      });
    }
    expect(compactChatHistory).toHaveBeenCalledTimes(2);
    // The summary they compacted into is left as it was
    expect(summary).toHaveLength(1);
  });

  it("leave a turn over the limit to the next check in checkpoint mode", async () => {
    process.env.NEXTCLI_COMPACTION = "checkpoint";
    resetCompactionMode();
    try {
      const result = await handlePostToolValidation(
        toolCalls,
        longHistory,
        options(false),
      );
      expect(result).toEqual({ chatHistory: longHistory, wasCompacted: false });
      expect(compactChatHistory).not.toHaveBeenCalled();
    } finally {
      delete process.env.NEXTCLI_COMPACTION;
      resetCompactionMode();
    }
  });

  it("compact before a call into the summary and a user turn", async () => {
    const result = await handlePreApiCompaction(longHistory, options(false));

    expect(result).toEqual({
      chatHistory: summaryAndContinue,
      wasCompacted: true,
    });
  });

  it("leave a normal turn under the limit as it is", async () => {
    for (const result of await runBoth(shortHistory, false)) {
      expect(result).toEqual({
        chatHistory: shortHistory,
        wasCompacted: false,
      });
    }
    expect(compactChatHistory).not.toHaveBeenCalled();
  });

  it("stop on Escape during a compaction without failing the turn", async () => {
    const abortController = new AbortController();
    vi.mocked(compactChatHistory).mockImplementation(async () => {
      abortController.abort();
      throw Object.assign(new Error("Compaction cancelled"), {
        name: "AbortError",
      });
    });
    const withController = { ...options(false), abortController };

    // Over the limit after a tool: a failed compaction throws, a cancel doesn't
    const postTool = await handlePostToolValidation(
      toolCalls,
      longHistory,
      withController,
    );
    const preApi = await handlePreApiCompaction(longHistory, withController);

    expect(postTool).toEqual({ chatHistory: longHistory, wasCompacted: false });
    expect(preApi).toEqual({ chatHistory: longHistory, wasCompacted: false });
    // The summary call got the turn's controller; once aborted, none starts
    expect(compactChatHistory).toHaveBeenCalledTimes(1);
    expect(vi.mocked(compactChatHistory).mock.calls[0][3]).toMatchObject({
      abortController,
    });
  });

  it("stop a run whose compaction fails with the reason, having written nothing", async () => {
    vi.mocked(compactChatHistory).mockRejectedValueOnce(
      new Error(
        "The summary (12,000 tokens) doesn't fit the request after it, so the conversation was left as it is.",
      ),
    );

    await expect(
      handlePostToolValidation(toolCalls, longHistory, options(false)),
    ).rejects.toThrow(
      "Context limit exceeded and compaction failed: The summary (12,000 tokens) doesn't fit",
    );
    expect(updateSessionHistory).not.toHaveBeenCalled();
  });

  it("saves a headless run's history before a checkpoint folds it, so the transcript keeps the folded turns", async () => {
    const checkpoint = [
      {
        message: { role: "user" as const, content: "[Checkpoint] Summary" },
        contextItems: [],
        conversationSummary: "Summary",
      },
      ...shortHistory,
    ];
    vi.mocked(compactChatHistory).mockResolvedValue({
      compactedHistory: checkpoint,
      compactionIndex: 0,
      compactionContent: "Summary",
      omittedMessages: 0,
      shortenedOutputs: 0,
      checkpoint: { foldedMessages: 1, keptMessages: 1 },
    });
    // Headless: the service is set up not to save on each change
    const service = new ChatHistoryService();
    await service.initialize(undefined, true);
    service.setHistory(longHistory);
    historyService.current = service;
    expect(updateSessionHistory).not.toHaveBeenCalled();

    await handleNormalAutoCompaction(longHistory, true, options(false));

    // The history as it was, with the turns the checkpoint folds
    expect(updateSessionHistory).toHaveBeenCalledTimes(1);
    expect(updateSessionHistory).toHaveBeenCalledWith(longHistory);
    expect(service.getHistory()).toEqual(checkpoint);
  });

  it("saves a headless run's history before a summary of everything replaces it", async () => {
    // Legacy, or a checkpoint with nothing older to fold: no tail kept
    const summary = {
      message: { role: "assistant" as const, content: "Summary" },
      contextItems: [],
      conversationSummary: "Summary",
    };
    vi.mocked(compactChatHistory).mockResolvedValue({
      compactedHistory: [summary],
      compactionIndex: 0,
      compactionContent: "Summary",
      omittedMessages: 0,
      shortenedOutputs: 0,
    });
    const service = new ChatHistoryService();
    await service.initialize(undefined, true);
    service.setHistory(longHistory);
    historyService.current = service;

    await handleNormalAutoCompaction(longHistory, true, options(false));

    expect(updateSessionHistory).toHaveBeenCalledTimes(1);
    expect(updateSessionHistory).toHaveBeenCalledWith(longHistory);
    expect(service.getHistory()[0]).toEqual(summary);
  });

  describe.each([
    [
      "before a call",
      (history: ChatHistoryItem[], opts: CompactionHelperOptions) =>
        handlePreApiCompaction(history, opts),
    ],
    [
      "after a tool",
      (history: ChatHistoryItem[], opts: CompactionHelperOptions) =>
        handlePostToolValidation(toolCalls, history, opts),
    ],
    [
      "at the end of a turn",
      (history: ChatHistoryItem[], opts: CompactionHelperOptions) =>
        handleNormalAutoCompaction(history, true, opts),
    ],
  ])("with the history service, compacting %s", (_, compact) => {
    async function compactInService(isHeadless: boolean) {
      vi.mocked(compactChatHistory).mockResolvedValue({
        compactedHistory: summary,
        compactionIndex: 0,
        compactionContent: "Summary",
        omittedMessages: 0,
        shortenedOutputs: 0,
      });
      const service = new ChatHistoryService();
      await service.initialize();
      // A notice from before the compaction, as cn serve adds when a tool
      // needs permission; it goes with the turns the summary replaces
      service.setHistory([
        ...longHistory,
        {
          message: {
            role: "system",
            content: "WARNING: Tool Read requires permission",
          },
          contextItems: [],
        },
      ]);
      historyService.current = service;
      // The TUI and cn serve show a notice by adding it to the service
      const result = await compact(service.getHistory(), {
        ...options(false),
        isHeadless,
        callbacks: {
          onSystemMessage: (message: string) => {
            service.addSystemMessage(message);
          },
        },
      });
      const shown = service
        .getHistory()
        .map((item) => [item.message.role, item.message.content]);
      return { result, shown };
    }

    it("keeps only the notices it showed after the summary", async () => {
      const { result, shown } = await compactInService(false);

      expect(shown).toEqual([
        ["assistant", "Summary"],
        ["system", "Compacting"],
        ["system", "Chat history auto-compacted."],
        ["user", COMPACTION_NEXT_PROMPT],
      ]);
      expect(result.wasCompacted).toBe(true);
      expect(result.chatHistory.at(-1)?.message.content).toBe(
        COMPACTION_NEXT_PROMPT,
      );
    });

    it("adds no notice to a headless run", async () => {
      const { shown } = await compactInService(true);

      expect(shown).toEqual([
        ["assistant", "Summary"],
        ["user", COMPACTION_NEXT_PROMPT],
      ]);
    });
  });

  it("size the summary for the user turn that follows it", async () => {
    vi.mocked(compactChatHistory).mockResolvedValue({
      compactedHistory: summary,
      compactionIndex: 0,
      compactionContent: "Summary",
      omittedMessages: 0,
      shortenedOutputs: 0,
    });
    await runBoth(longHistory, false);
    await handlePreApiCompaction(longHistory, options(false));

    expect(compactChatHistory).toHaveBeenCalledTimes(3);
    for (const [, , , compactionOptions] of vi.mocked(compactChatHistory).mock
      .calls) {
      expect(compactionOptions?.followedBy).toEqual([
        {
          message: { role: "user", content: COMPACTION_NEXT_PROMPT },
          contextItems: [],
        },
      ]);
    }
  });
});
