import type { ChatHistoryItem, ToolStatus } from "@nextcli/chat-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { convertFromUnifiedHistory } from "../conversion/messageConversion.js";
import { services } from "../services/index.js";

import { AgentLoopBudget } from "./agentLoopLimits.js";
// eslint-disable-next-line
import { handleToolCalls } from "./handleToolCalls.js"; // for some reason can't resolve import groups here

// Mock the services
vi.mock("../services/index.js", () => ({
  services: {
    chatHistory: {
      isReady: vi.fn(),
      addAssistantMessage: vi.fn(),
      addToolResult: vi.fn(),
      updateToolStatus: vi.fn(),
      addHistoryItem: vi.fn(),
      getHistory: vi.fn(() => []),
    },
    toolPermissions: {
      getState: vi.fn().mockReturnValue({
        permissions: { defaultPermission: "allow" },
      }),
    },
  },
  serviceContainer: {
    get: vi.fn().mockResolvedValue({
      permissions: { defaultPermission: "allow" },
    }),
  },
  SERVICE_NAMES: {
    TOOL_PERMISSIONS: "toolPermissions",
  },
}));

// Mock the helper functions
vi.mock("./streamChatResponse.helpers.js", () => ({
  preprocessStreamedToolCalls: vi.fn(),
  executeStreamedToolCalls: vi.fn(),
  capToolResult: vi.fn((result: string) => result),
}));

// Import the mocked modules
import {
  executeStreamedToolCalls,
  preprocessStreamedToolCalls,
  type ToolResultWithStatus,
} from "./streamChatResponse.helpers.js";

const mockPreprocess = vi.mocked(preprocessStreamedToolCalls);
const mockExecute = vi.mocked(executeStreamedToolCalls);

describe("handleToolCalls - duplicate tool_result prevention", () => {
  let chatHistory: ChatHistoryItem[];

  beforeEach(() => {
    vi.clearAllMocks();
    chatHistory = [
      {
        message: { role: "user", content: "Test prompt" },
        contextItems: [],
      },
    ];

    // Default: service is ready
    vi.mocked(services.chatHistory.isReady).mockReturnValue(true);
  });

  /**
   * This test verifies that preprocessing errors are stored in toolCallStates
   * (on the assistant message) rather than as separate tool history items.
   *
   * If errors were added as separate history items, convertFromUnifiedHistory
   * would generate duplicate tool_result messages - one from the standalone
   * tool history item and one from the toolCallStates.
   */
  it("should store preprocessing errors in toolCallStates, not as separate history items", async () => {
    const toolCalls = [
      {
        id: "tool-call-1",
        name: "invalid_tool",
        arguments: {},
        argumentsStr: "{}",
        startNotified: false,
      },
    ];

    // Simulate preprocessing error
    mockPreprocess.mockResolvedValue({
      preprocessedCalls: [],
      deferredCalls: [],
      errorChatEntries: [
        {
          role: "tool",
          tool_call_id: "tool-call-1",
          content: "Tool invalid_tool not found",
        },
      ],
    });

    mockExecute.mockResolvedValue({
      hasRejection: false,
      chatHistoryEntries: [],
    });

    await handleToolCalls({
      toolCalls,
      chatHistory,
      content: "Let me try that tool",
      callbacks: undefined,
      isHeadless: false,
    });

    // CRITICAL: addToolResult should be called to update the toolCallState
    expect(services.chatHistory.addToolResult).toHaveBeenCalledWith(
      "tool-call-1",
      "Tool invalid_tool not found",
      "errored",
    );

    // CRITICAL: addHistoryItem should NOT be called
    // (previously, errors were added as separate history items which caused duplicates)
    expect(services.chatHistory.addHistoryItem).not.toHaveBeenCalled();
  });

  it("hands over the history with the step that called the tools before any of them runs", async () => {
    vi.mocked(services.chatHistory.isReady).mockReturnValue(false);
    mockPreprocess.mockResolvedValue({
      preprocessedCalls: [],
      deferredCalls: [],
      errorChatEntries: [],
    });
    mockExecute.mockResolvedValue({
      hasRejection: false,
      chatHistoryEntries: [],
    });
    const seen: { last?: ChatHistoryItem; toolWork: number }[] = [];

    await handleToolCalls({
      toolCalls: [
        {
          id: "call-1",
          name: "Read",
          arguments: { filepath: "app.log" },
          argumentsStr: '{"filepath":"app.log"}',
          startNotified: false,
        },
      ],
      chatHistory,
      content: "Reading the log",
      callbacks: undefined,
      isHeadless: true,
      onStepAdded: (history) =>
        seen.push({
          last: history.at(-1),
          toolWork:
            mockPreprocess.mock.calls.length + mockExecute.mock.calls.length,
        }),
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].toolWork).toBe(0);
    expect(seen[0].last?.message.content).toBe("Reading the log");
    expect(seen[0].last?.toolCallStates?.[0].status).toBe("generated");
  });

  it("passes the injected permissions source and the run's budget on to tool execution", async () => {
    const getPermissions = vi.fn(async () => ({ policies: [] }));
    const budget = new AgentLoopBudget();
    const toolCalls = [
      {
        id: "tool-call-1",
        name: "Read",
        arguments: {},
        argumentsStr: "{}",
        startNotified: false,
      },
    ];
    mockPreprocess.mockResolvedValue({
      preprocessedCalls: [{ ...toolCalls[0], tool: { name: "Read" } } as any],
      deferredCalls: [],
      errorChatEntries: [],
    });
    mockExecute.mockResolvedValue({
      hasRejection: false,
      chatHistoryEntries: [],
    });

    await handleToolCalls({
      toolCalls,
      chatHistory,
      content: "",
      callbacks: undefined,
      isHeadless: true,
      getPermissions,
      budget,
    });

    expect(mockExecute).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      true,
      undefined,
      getPermissions,
      expect.any(Function),
      budget,
    );
  });

  /**
   * This test verifies that when converting history to API format,
   * we get exactly one tool_result per tool call - not duplicates.
   */
  it("should produce exactly one tool_result per tool call when converting to API format", async () => {
    // Simulate history with an assistant message that has toolCallStates with output
    const historyWithToolResults: ChatHistoryItem[] = [
      {
        message: { role: "user", content: "Run a command" },
        contextItems: [],
      },
      {
        message: {
          role: "assistant",
          content: "I'll run that for you",
          toolCalls: [
            {
              id: "tool-call-1",
              type: "function",
              function: { name: "run_command", arguments: '{"cmd":"ls"}' },
            },
          ],
        },
        contextItems: [],
        toolCallStates: [
          {
            toolCallId: "tool-call-1",
            toolCall: {
              id: "tool-call-1",
              type: "function",
              function: { name: "run_command", arguments: '{"cmd":"ls"}' },
            },
            status: "done" as ToolStatus,
            parsedArgs: { cmd: "ls" },
            output: [
              {
                content: "file1.txt\nfile2.txt",
                name: "Tool Result",
                description: "Tool execution result",
              },
            ],
          },
        ],
      },
    ];

    const messages = convertFromUnifiedHistory(historyWithToolResults);

    // Count tool messages
    const toolMessages = messages.filter((m) => m.role === "tool");

    // Should have exactly ONE tool message, not duplicates
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]).toEqual({
      role: "tool",
      content: "file1.txt\nfile2.txt",
      tool_call_id: "tool-call-1",
    });
  });

  /**
   * This test simulates the bug that was occurring:
   * If tool errors are added as separate history items AND stored in toolCallStates,
   * convertFromUnifiedHistory would produce duplicate tool_result messages.
   */
  it("should NOT produce duplicate tool_results even with errored tool calls", async () => {
    // Simulate history where error is stored in toolCallStates (correct approach)
    const historyWithErroredTool: ChatHistoryItem[] = [
      {
        message: { role: "user", content: "Use invalid tool" },
        contextItems: [],
      },
      {
        message: {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "tool-call-error",
              type: "function",
              function: { name: "nonexistent", arguments: "{}" },
            },
          ],
        },
        contextItems: [],
        toolCallStates: [
          {
            toolCallId: "tool-call-error",
            toolCall: {
              id: "tool-call-error",
              type: "function",
              function: { name: "nonexistent", arguments: "{}" },
            },
            status: "errored" as ToolStatus,
            parsedArgs: {},
            output: [
              {
                content: "Tool nonexistent not found",
                name: "Tool Result",
                description: "Tool execution result",
              },
            ],
          },
        ],
      },
    ];

    const messages = convertFromUnifiedHistory(historyWithErroredTool);

    // Count tool messages with this specific ID
    const toolMessagesForCall = messages.filter(
      (m) => m.role === "tool" && (m as any).tool_call_id === "tool-call-error",
    );

    // Should have exactly ONE tool message for this tool call
    expect(toolMessagesForCall).toHaveLength(1);
    expect(toolMessagesForCall[0]).toEqual({
      role: "tool",
      content: "Tool nonexistent not found",
      tool_call_id: "tool-call-error",
    });
  });

  /**
   * This test verifies the problematic pattern that WOULD cause duplicates
   * (for documentation purposes - this is what we're preventing).
   */
  it("demonstrates the duplicate bug when tool messages are stored separately", () => {
    // BAD PATTERN: Having both a standalone tool message AND toolCallStates
    // This is what the old code did, and it caused the duplicate tool_result error
    const badHistoryWithDuplicates: ChatHistoryItem[] = [
      {
        message: { role: "user", content: "Run command" },
        contextItems: [],
      },
      {
        message: {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "duplicate-call",
              type: "function",
              function: { name: "run_command", arguments: '{"cmd":"ls"}' },
            },
          ],
        },
        contextItems: [],
        toolCallStates: [
          {
            toolCallId: "duplicate-call",
            toolCall: {
              id: "duplicate-call",
              type: "function",
              function: { name: "run_command", arguments: '{"cmd":"ls"}' },
            },
            status: "done" as ToolStatus,
            parsedArgs: { cmd: "ls" },
            output: [
              {
                content: "Result from toolCallStates",
                name: "Tool Result",
                description: "Tool execution result",
              },
            ],
          },
        ],
      },
      // BAD: Standalone tool message that should NOT exist
      // (This is what the old buggy code was adding)
      {
        message: {
          role: "tool",
          content: "Result from standalone message",
          toolCallId: "duplicate-call",
        },
        contextItems: [],
      },
    ];

    const messages = convertFromUnifiedHistory(badHistoryWithDuplicates);

    // Count tool messages with this ID - this demonstrates the bug
    const toolMessagesForCall = messages.filter(
      (m) => m.role === "tool" && (m as any).tool_call_id === "duplicate-call",
    );

    // With the bad pattern, we get TWO tool messages (the bug!)
    // This would cause: "each tool_use must have a single result"
    expect(toolMessagesForCall).toHaveLength(2);

    // The fix ensures we never create this bad pattern in the first place
  });

  /**
   * Test that the fallback path (when service is not ready) also
   * updates toolCallStates instead of adding separate items.
   */
  it("should update toolCallStates in fallback mode for preprocessing errors", async () => {
    // Service not ready - use fallback path
    vi.mocked(services.chatHistory.isReady).mockReturnValue(false);

    const toolCalls = [
      {
        id: "fallback-tool-1",
        name: "broken_tool",
        arguments: { arg: "value" },
        argumentsStr: '{"arg":"value"}',
        startNotified: false,
      },
    ];

    // Simulate preprocessing error
    mockPreprocess.mockResolvedValue({
      preprocessedCalls: [],
      deferredCalls: [],
      errorChatEntries: [
        {
          role: "tool",
          tool_call_id: "fallback-tool-1",
          content: "Tool broken_tool not found",
        },
      ],
    });

    mockExecute.mockResolvedValue({
      hasRejection: false,
      chatHistoryEntries: [],
    });

    await handleToolCalls({
      toolCalls,
      chatHistory,
      content: "",
      callbacks: undefined,
      isHeadless: false,
    });

    // In fallback mode, service methods should NOT be called for adding results
    expect(services.chatHistory.addToolResult).not.toHaveBeenCalled();
    expect(services.chatHistory.addHistoryItem).not.toHaveBeenCalled();

    // The local chatHistory should have the assistant message with toolCallStates
    // (handleToolCalls adds this via createHistoryItem in fallback mode)
    const assistantItem = chatHistory.find(
      (item) =>
        item.message.role === "assistant" && item.toolCallStates?.length,
    );

    expect(assistantItem).toBeDefined();
    const toolState = assistantItem!.toolCallStates!.find(
      (ts) => ts.toolCallId === "fallback-tool-1",
    );

    // The toolState should be updated with the error
    expect(toolState).toBeDefined();
    expect(toolState!.status).toBe("errored");
    expect(toolState!.output).toEqual([
      {
        content: "Tool broken_tool not found",
        name: "Tool Result",
        description: "Tool execution result",
      },
    ]);

    // CRITICAL: No separate tool message should be added to chatHistory
    const separateToolMessages = chatHistory.filter(
      (item) => item.message.role === "tool",
    );
    expect(separateToolMessages).toHaveLength(0);
  });
});

describe("handleToolCalls - loop guards", () => {
  const call = (id: string, args: Record<string, unknown>) => ({
    id,
    name: "Read",
    arguments: args,
    argumentsStr: JSON.stringify(args),
    startNotified: false,
  });
  const priorTurn = (id: string, args: string): ChatHistoryItem => ({
    message: {
      role: "assistant",
      content: "",
      toolCalls: [
        { id, type: "function", function: { name: "Read", arguments: args } },
      ],
    },
    contextItems: [],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(services.chatHistory.isReady).mockReturnValue(true);
    mockPreprocess.mockImplementation(async (_headless, toolCalls) => ({
      preprocessedCalls: toolCalls as any,
      deferredCalls: [],
      errorChatEntries: [],
    }));
    mockExecute.mockResolvedValue({
      hasRejection: false,
      chatHistoryEntries: [],
    });
  });

  // #12702
  it("cancels the third identical consecutive call instead of running it", async () => {
    vi.mocked(services.chatHistory.getHistory).mockReturnValue([
      priorTurn("call-1", '{"path":"a.ts"}'),
      priorTurn("call-2", '{"path":"a.ts"}'),
    ]);

    await handleToolCalls({
      toolCalls: [call("call-3", { path: "a.ts" })],
      chatHistory: [],
      content: "",
      callbacks: undefined,
      isHeadless: true,
    });

    expect(services.chatHistory.addToolResult).toHaveBeenCalledWith(
      "call-3",
      expect.stringContaining("already called with these exact arguments"),
      "canceled",
    );
    // Nothing is left to preprocess or run
    expect(mockPreprocess).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("runs a repeated call when the arguments differ (key order ignored)", async () => {
    vi.mocked(services.chatHistory.getHistory).mockReturnValue([
      priorTurn("call-1", '{"path":"a.ts","limit":5}'),
      priorTurn("call-2", '{"limit":5,"path":"a.ts"}'),
    ]);

    await handleToolCalls({
      toolCalls: [call("call-3", { path: "b.ts", limit: 5 })],
      chatHistory: [],
      content: "",
      callbacks: undefined,
      isHeadless: true,
    });

    expect(services.chatHistory.addToolResult).not.toHaveBeenCalled();
    expect(vi.mocked(mockPreprocess).mock.calls[0][1]).toHaveLength(1);
  });

  // #12626
  it("gives a tool call that reuses an earlier id a fresh id", async () => {
    vi.mocked(services.chatHistory.getHistory).mockReturnValue([
      priorTurn("toolu_1", '{"path":"a.ts"}'),
    ]);
    const toolCalls = [
      call("toolu_1", { path: "b.ts" }),
      call("toolu_1", { path: "c.ts" }),
    ];

    await handleToolCalls({
      toolCalls,
      chatHistory: [],
      content: "",
      callbacks: undefined,
      isHeadless: true,
    });

    const ids = toolCalls.map((tc) => tc.id);
    expect(ids[0]).not.toBe("toolu_1");
    expect(ids[1]).not.toBe("toolu_1");
    expect(new Set(ids).size).toBe(2);
    const stored = vi.mocked(services.chatHistory.addAssistantMessage).mock
      .calls[0][1] as { id: string }[];
    expect(stored.map((tc) => tc.id)).toEqual(ids);
  });

  // #12246
  it("stores the model's reasoning with the assistant message", async () => {
    const reasoning = {
      active: false,
      text: "Look at a.ts",
      startAt: 0,
      textField: "reasoning_content" as const,
    };

    await handleToolCalls({
      toolCalls: [call("call-9", { path: "a.ts" })],
      chatHistory: [],
      content: "",
      callbacks: undefined,
      isHeadless: true,
      reasoning,
    });
    await handleToolCalls({
      toolCalls: [],
      chatHistory: [],
      content: "Done",
      callbacks: undefined,
      isHeadless: true,
      reasoning,
    });

    const calls = vi.mocked(services.chatHistory.addAssistantMessage).mock
      .calls;
    expect(calls[0][3]).toBe(reasoning);
    expect(calls[1]).toEqual(["Done", undefined, undefined, reasoning]);
  });

  it("stores a reply that is reasoning only", async () => {
    const reasoning = {
      active: false,
      text: "",
      startAt: 0,
      details: [{ type: "reasoning.text" as const, signature: "sig" }],
    };
    vi.mocked(services.chatHistory.addAssistantMessage).mockClear();

    await handleToolCalls({
      toolCalls: [],
      chatHistory: [],
      content: "",
      callbacks: undefined,
      isHeadless: true,
      reasoning,
    });
    await handleToolCalls({
      toolCalls: [],
      chatHistory: [],
      content: "",
      callbacks: undefined,
      isHeadless: true,
    });

    const calls = vi.mocked(services.chatHistory.addAssistantMessage).mock
      .calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["", undefined, undefined, reasoning]);
  });
});

// A subagent keeps its steps in its own history. The main session's history
// service stays ready beside it, and is never written.
describe("handleToolCalls - a subagent's own history", () => {
  const call = (id: string, filepath: string) => ({
    id,
    name: "Read",
    arguments: { filepath },
    argumentsStr: JSON.stringify({ filepath }),
    startNotified: false,
  });
  const result = (
    id: string,
    content: string,
    status: ToolStatus,
  ): ToolResultWithStatus => ({
    role: "tool",
    tool_call_id: id,
    content,
    status,
  });
  // As executeStreamedToolCalls does: each result goes to the writer it is
  // given as it comes
  const executesWith = (
    results: ToolResultWithStatus[],
    hasRejection = false,
  ) =>
    mockExecute.mockImplementation(async (...args) => {
      const writeResult = args[5]!;
      for (const r of results) {
        writeResult(r.tool_call_id, r.status, String(r.content));
      }
      return { hasRejection, chatHistoryEntries: results };
    });
  const expectSessionUntouched = () => {
    expect(services.chatHistory.addAssistantMessage).not.toHaveBeenCalled();
    expect(services.chatHistory.addToolResult).not.toHaveBeenCalled();
    expect(services.chatHistory.updateToolStatus).not.toHaveBeenCalled();
  };
  let chatHistory: ChatHistoryItem[];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(services.chatHistory.isReady).mockReturnValue(true);
    vi.mocked(services.chatHistory.getHistory).mockReturnValue([]);
    mockPreprocess.mockImplementation(async (_headless, toolCalls) => ({
      preprocessedCalls: toolCalls as any,
      deferredCalls: [],
      errorChatEntries: [],
    }));
    chatHistory = [
      { message: { role: "user", content: "the task" }, contextItems: [] },
    ];
  });

  it("sends each tool result back to the subagent, not 'Tool cancelled'", async () => {
    executesWith([
      result("call-a", "contents of a.ts", "done"),
      result("call-b", "Error executing tool Read: no b.ts", "errored"),
      result("call-c", "Canceled: the session was interrupted", "canceled"),
    ]);

    await handleToolCalls({
      toolCalls: [
        call("call-a", "a.ts"),
        call("call-b", "b.ts"),
        call("call-c", "c.ts"),
      ],
      chatHistory,
      content: "",
      callbacks: undefined,
      isHeadless: false,
      ownHistory: true,
    });

    const states = chatHistory[1].toolCallStates!;
    expect(states.map((ts) => ts.status)).toEqual([
      "done",
      "errored",
      "canceled",
    ]);
    const toolMessages = convertFromUnifiedHistory(chatHistory).filter(
      (m) => m.role === "tool",
    );
    expect(toolMessages.map((m) => m.content)).toEqual([
      "contents of a.ts",
      "Error executing tool Read: no b.ts",
      "Canceled: the session was interrupted",
    ]);
    expectSessionUntouched();
  });

  // The refusal is in the child's history: it goes on, and reports to the
  // run that started it. A main run still ends there (below).
  it("keeps the results and goes on after a headless refusal", async () => {
    executesWith(
      [
        result("call-a", "contents of a.ts", "done"),
        result("call-b", "Permission denied", "canceled"),
      ],
      true,
    );

    const endsEarly = await handleToolCalls({
      toolCalls: [call("call-a", "a.ts"), call("call-b", "b.ts")],
      chatHistory,
      content: "",
      callbacks: undefined,
      isHeadless: true,
      ownHistory: true,
    });

    expect(endsEarly).toBe(false);
    expect(
      chatHistory[1].toolCallStates!.map((ts) => ts.output?.[0]?.content),
    ).toEqual(["contents of a.ts", "Permission denied"]);
    expectSessionUntouched();
  });

  // Providers reuse ids (#12626): the child's results go to its own step, so
  // the main session's result for the same id stays as it was
  it("leaves the main session alone when a call reuses one of its ids", async () => {
    vi.mocked(services.chatHistory.getHistory).mockReturnValue([
      {
        message: {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "Read", arguments: '{"filepath":"a.ts"}' },
            },
          ],
        },
        contextItems: [],
      },
    ]);
    executesWith([result("call_1", "contents of b.ts", "done")]);

    await handleToolCalls({
      toolCalls: [call("call_1", "b.ts")],
      chatHistory,
      content: "",
      callbacks: undefined,
      isHeadless: false,
      ownHistory: true,
    });

    expect(chatHistory[1].toolCallStates![0]).toMatchObject({
      toolCallId: "call_1",
      status: "done",
      output: [{ content: "contents of b.ts" }],
    });
    expectSessionUntouched();
  });
});

// A subagent may change files, and an Edit computes the new file content when
// it is preprocessed, so the calls after a subagent wait for it to run
describe("handleToolCalls - calls after one that runs alone", () => {
  const call = (id: string, name: string) => ({
    id,
    name,
    arguments: {},
    argumentsStr: "{}",
    startNotified: false,
  });
  let events: string[];
  let rejectFirstGroup: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(services.chatHistory.isReady).mockReturnValue(true);
    vi.mocked(services.chatHistory.getHistory).mockReturnValue([]);
    events = [];
    rejectFirstGroup = false;
    // As the real one: it stops after a Subagent call and defers the rest
    mockPreprocess.mockImplementation(async (_headless, toolCalls) => {
      events.push(`preprocess ${toolCalls.map((tc) => tc.id).join(" ")}`);
      const end = toolCalls.findIndex((tc) => tc.name === "Subagent") + 1;
      const group = end > 0 ? toolCalls.slice(0, end) : toolCalls;
      return {
        preprocessedCalls: group as any,
        errorChatEntries: [],
        deferredCalls: toolCalls.slice(group.length),
      };
    });
    mockExecute.mockImplementation(async (calls) => {
      events.push(`execute ${calls.map((c) => c.id).join(" ")}`);
      const first = events.filter((e) => e.startsWith("execute")).length === 1;
      return {
        hasRejection: first && rejectFirstGroup,
        chatHistoryEntries: calls.map((c) => ({
          role: "tool" as const,
          tool_call_id: c.id,
          content: "ok",
          status: "done" as const,
        })),
      };
    });
  });

  it("preprocesses the calls after a Subagent call only once it has run", async () => {
    await handleToolCalls({
      toolCalls: [
        call("call_1", "Read"),
        call("call_2", "Subagent"),
        call("call_3", "Edit"),
        call("call_4", "Read"),
      ],
      chatHistory: [],
      content: "",
      callbacks: undefined,
      isHeadless: false,
    });

    expect(events).toEqual([
      "preprocess call_1 call_2 call_3 call_4",
      "execute call_1 call_2",
      "preprocess call_3 call_4",
      "execute call_3 call_4",
    ]);
  });

  it("runs the later calls and still ends a headless step at an earlier refusal", async () => {
    rejectFirstGroup = true;

    const endsEarly = await handleToolCalls({
      toolCalls: [call("call_1", "Subagent"), call("call_2", "Read")],
      chatHistory: [],
      content: "",
      callbacks: undefined,
      isHeadless: true,
    });

    expect(events).toEqual([
      "preprocess call_1 call_2",
      "execute call_1",
      "preprocess call_2",
      "execute call_2",
    ]);
    expect(endsEarly).toBe(true);
  });
});
