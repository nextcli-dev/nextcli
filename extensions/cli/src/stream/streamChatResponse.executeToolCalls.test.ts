import { beforeEach, describe, expect, it, vi } from "vitest";

import { getDefaultToolPolicies } from "../permissions/defaultPolicies.js";
import { toolPermissionManager } from "../permissions/permissionManager.js";
import type { ToolPermissions } from "../permissions/types.js";
import { SUBAGENT_TOOL_META } from "../subagent/index.js";
import { ToolInterruptedError } from "../tools/toolInterruptedError.js";
import type { PreprocessedToolCall, Tool } from "../tools/types.js";

import { AgentLoopBudget } from "./agentLoopLimits.js";
import {
  capToolResult,
  executeStreamedToolCalls,
  preprocessStreamedToolCalls,
} from "./streamChatResponse.helpers.js";

vi.mock("../services/index.js", () => ({
  services: {
    chatHistory: {
      addToolResult: vi.fn(),
      updateToolStatus: vi.fn(),
    },
  },
  serviceContainer: {
    get: vi.fn().mockResolvedValue({ permissions: { policies: [] } }),
  },
  SERVICE_NAMES: { TOOL_PERMISSIONS: "toolPermissions" },
}));

vi.mock("../permissions/permissionChecker.js", () => ({
  checkToolPermission: vi.fn(() => ({ permission: "allow" })),
}));

vi.mock("../tools/index.js", () => ({
  executeToolCall: vi.fn(),
  getAllAvailableTools: vi.fn(),
  validateToolCallArgsPresent: vi.fn(),
}));

vi.mock("../telemetry/telemetryService.js", () => ({
  telemetryService: { logToolResult: vi.fn() },
}));

vi.mock("../util/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { services } = await import("../services/index.js");
const { checkToolPermission } = await import(
  "../permissions/permissionChecker.js"
);
const { executeToolCall, getAllAvailableTools } = await import(
  "../tools/index.js"
);

function readCall(id: string): PreprocessedToolCall {
  return {
    id,
    name: "Read",
    arguments: { filepath: "/test.txt" },
    argumentsStr: '{"filepath":"/test.txt"}',
    startNotified: false,
    tool: { name: "Read" } as any,
  };
}

describe("executeStreamedToolCalls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "allow" });
  });

  it("executes allowed tool calls and records the result", async () => {
    vi.mocked(executeToolCall).mockResolvedValue("file contents");
    const callbacks = { onToolStart: vi.fn(), onToolResult: vi.fn() };

    const { chatHistoryEntries, hasRejection } = await executeStreamedToolCalls(
      [readCall("call_1")],
      callbacks,
      true,
    );

    expect(hasRejection).toBe(false);
    expect(chatHistoryEntries).toEqual([
      {
        role: "tool",
        tool_call_id: "call_1",
        content: "file contents",
        status: "done",
      },
    ]);
    // A subagent's progress marks the call by its id
    expect(callbacks.onToolStart).toHaveBeenCalledWith(
      "Read",
      { filepath: "/test.txt" },
      "call_1",
    );
    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      "file contents",
      "Read",
      "done",
      "call_1",
    );
    expect(services.chatHistory.addToolResult).toHaveBeenCalledWith(
      "call_1",
      "file contents",
      "done",
    );
  });

  it("cancels excluded tool calls without running them", async () => {
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "exclude" });

    const { chatHistoryEntries, hasRejection } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
    );

    expect(hasRejection).toBe(true);
    expect(chatHistoryEntries[0]).toMatchObject({
      // The model is told an unattended run can't use it, and to try another way
      content: expect.stringContaining(
        "isn't allowed in an unattended run. Use a different approach.",
      ),
      status: "canceled",
    });
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it("keeps the short denial message when someone is present", async () => {
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "exclude" });

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      false,
    );

    expect(chatHistoryEntries[0]).toMatchObject({
      content: "Command blocked by security policy",
    });
  });

  it("checks tool calls against the injected permissions source", async () => {
    const custom = { policies: [{ tool: "Read", permission: "exclude" }] };
    const getPermissions = vi.fn(async () => custom as any);
    // Excludes only when handed the injected permissions, not the session's
    vi.mocked(checkToolPermission).mockImplementation((_call, permissions) =>
      permissions === (custom as any)
        ? { permission: "exclude" }
        : { permission: "allow" },
    );

    const { chatHistoryEntries, hasRejection } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
      undefined,
      getPermissions,
    );

    // The refusal is worded from the same read
    expect(getPermissions).toHaveBeenCalledOnce();
    expect(hasRejection).toBe(true);
    expect(chatHistoryEntries[0]).toMatchObject({
      content: expect.stringContaining(
        "isn't allowed in an unattended run. Use a different approach.",
      ),
      status: "canceled",
    });
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it("runs an allowed call under the injected permissions source", async () => {
    vi.mocked(executeToolCall).mockResolvedValue("file contents");
    const custom = { policies: [{ tool: "Read", permission: "allow" }] };
    vi.mocked(checkToolPermission).mockImplementation((_call, permissions) =>
      permissions === (custom as any)
        ? { permission: "allow" }
        : { permission: "exclude" },
    );

    const { hasRejection } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
      undefined,
      async () => custom as any,
    );

    expect(hasRejection).toBe(false);
    expect(executeToolCall).toHaveBeenCalled();
  });

  it("records tool errors as errored results", async () => {
    vi.mocked(executeToolCall).mockRejectedValue(new Error("Execution failed"));

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
    );

    expect(chatHistoryEntries[0]).toMatchObject({
      content: "Error executing tool Read: Execution failed",
      status: "errored",
    });
  });

  // #12700
  it("caps oversized tool results before they reach the model", async () => {
    vi.mocked(executeToolCall).mockResolvedValue("x".repeat(500_000));

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
    );

    const content = String(chatHistoryEntries[0].content);
    expect(content.length).toBeLessThan(101_000);
    expect(content).toContain("characters of tool output truncated");
  });

  it("caps oversized error messages too", async () => {
    vi.mocked(executeToolCall).mockRejectedValue(
      new Error("stderr line\n".repeat(50_000)),
    );

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
    );

    expect(String(chatHistoryEntries[0].content)).toContain(
      "lines of tool output truncated",
    );
  });
});

// #12701: a tool call must never start once the turn is interrupted
describe("executeStreamedToolCalls after an interrupt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "allow" });
  });

  it("cancels every call when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const { chatHistoryEntries, hasRejection } = await executeStreamedToolCalls(
      [readCall("call_1"), readCall("call_2")],
      undefined,
      true,
      controller.signal,
    );

    expect(executeToolCall).not.toHaveBeenCalled();
    expect(hasRejection).toBe(true);
    expect(chatHistoryEntries).toHaveLength(2);
    for (const entry of chatHistoryEntries) {
      expect(entry).toMatchObject({
        status: "canceled",
        content: expect.stringContaining("interrupted"),
      });
    }
  });

  it("does not run a call approved after the interrupt", async () => {
    const controller = new AbortController();
    vi.mocked(checkToolPermission).mockImplementation(() => {
      controller.abort();
      return { permission: "allow" };
    });

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
      controller.signal,
    );

    expect(executeToolCall).not.toHaveBeenCalled();
    expect(chatHistoryEntries[0]).toMatchObject({ status: "canceled" });
  });

  it("records a call interrupted before the tool ran as canceled", async () => {
    vi.mocked(executeToolCall).mockRejectedValue(new ToolInterruptedError());

    const { chatHistoryEntries, hasRejection } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
      new AbortController().signal,
    );

    expect(hasRejection).toBe(true);
    expect(chatHistoryEntries[0]).toMatchObject({
      status: "canceled",
      content: expect.stringContaining("interrupted"),
    });
  });

  it("records a result the tool returned as the turn was stopped", async () => {
    // AskQuestion's dismiss: the answer settles the tool, then the turn aborts
    const controller = new AbortController();
    vi.mocked(executeToolCall).mockImplementation(async () => {
      controller.abort();
      return "The user dismissed your questions";
    });

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
      controller.signal,
    );

    expect(chatHistoryEntries[0]).toMatchObject({
      status: "done",
      content: "The user dismissed your questions",
    });
  });

  // cn serve's /pause while the client is asked
  it("takes back a question the turn was interrupted on", async () => {
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "ask" });
    const controller = new AbortController();
    let asked!: () => void;
    const wasAsked = new Promise<void>((resolve) => (asked = resolve));

    const execution = executeStreamedToolCalls(
      [readCall("call_1")],
      { onToolPermissionRequest: () => asked() },
      false,
      controller.signal,
    );
    try {
      await wasAsked;
      controller.abort();
      expect(toolPermissionManager.getPendingRequestIds()).toEqual([]);

      const { chatHistoryEntries, hasRejection } = await execution;
      expect(executeToolCall).not.toHaveBeenCalled();
      expect(hasRejection).toBe(true);
      expect(chatHistoryEntries[0]).toMatchObject({
        status: "canceled",
        content: expect.stringContaining("interrupted"),
      });
    } finally {
      // Without the fix nothing answers the question: end the call
      for (const id of toolPermissionManager.getPendingRequestIds()) {
        toolPermissionManager.rejectRequest(id);
      }
    }
  });

  it("keeps the user's refusal when the user also stops the turn", async () => {
    // The terminal UI's "no, and stop": the rejection, then the abort
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "ask" });
    const controller = new AbortController();

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [readCall("call_1")],
      {
        onToolPermissionRequest: (_name, _args, requestId) => {
          toolPermissionManager.rejectRequest(requestId);
          controller.abort();
        },
      },
      false,
      controller.signal,
    );

    expect(executeToolCall).not.toHaveBeenCalled();
    expect(chatHistoryEntries[0]).toMatchObject({
      status: "canceled",
      content: "Permission denied by user",
    });
  });

  it("passes the signal to the tool", async () => {
    vi.mocked(executeToolCall).mockResolvedValue("ok");
    const controller = new AbortController();

    await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
      controller.signal,
    );

    expect(executeToolCall).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ signal: controller.signal }),
    );
  });
});

describe("executeStreamedToolCalls with Subagent calls", () => {
  const callOf = (id: string, tool: Tool): PreprocessedToolCall => ({
    id,
    name: tool.name,
    arguments: {},
    argumentsStr: "{}",
    startNotified: false,
    tool,
  });
  const bash = (id: string) => callOf(id, { name: "Bash" } as Tool);
  const read = (id: string) => callOf(id, { name: "Read" } as Tool);
  // The real Subagent tool definition, so the test follows its flag
  const subagent = (id: string) => callOf(id, SUBAGENT_TOOL_META);

  // Each tool logs its start, yields to the event loop, then logs its end
  let events: string[];
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "allow" });
    events = [];
    vi.mocked(executeToolCall).mockImplementation(async (call) => {
      events.push(`start ${call.id}`);
      await new Promise((resolve) => setImmediate(resolve));
      events.push(`end ${call.id}`);
      return `result ${call.id}`;
    });
  });

  it("runs a Subagent call after the calls before it and before the calls after it", async () => {
    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [bash("call_1"), subagent("call_2"), read("call_3")],
      undefined,
      true,
    );

    expect(events).toEqual([
      "start call_1",
      "end call_1",
      "start call_2",
      "end call_2",
      "start call_3",
      "end call_3",
    ]);
    expect(chatHistoryEntries.map((e) => [e.tool_call_id, e.status])).toEqual([
      ["call_1", "done"],
      ["call_2", "done"],
      ["call_3", "done"],
    ]);
  });

  it("runs Subagent calls side by side, once the calls before them are done", async () => {
    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [bash("call_1"), subagent("call_2"), subagent("call_3")],
      undefined,
      true,
    );

    expect(events).toEqual([
      "start call_1",
      "end call_1",
      "start call_2",
      "start call_3",
      "end call_2",
      "end call_3",
    ]);
    expect(chatHistoryEntries.map((e) => [e.tool_call_id, e.status])).toEqual([
      ["call_1", "done"],
      ["call_2", "done"],
      ["call_3", "done"],
    ]);
  });

  it("still runs other calls side by side", async () => {
    await executeStreamedToolCalls(
      [read("call_1"), bash("call_2")],
      undefined,
      true,
    );

    expect(events.indexOf("start call_2")).toBeLessThan(
      events.indexOf("end call_1"),
    );
  });

  it("does not start a Subagent call when the turn is interrupted while it waits", async () => {
    // The Bash call is interrupted once the Subagent call is approved and waiting
    const controller = new AbortController();
    vi.mocked(executeToolCall).mockImplementation(async (call) => {
      events.push(`start ${call.id}`);
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      return "ok";
    });

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [bash("call_1"), subagent("call_2")],
      undefined,
      true,
      controller.signal,
    );

    expect(events).toEqual(["start call_1"]);
    expect(chatHistoryEntries[1]).toMatchObject({
      tool_call_id: "call_2",
      status: "canceled",
      content: expect.stringContaining("interrupted"),
    });
  });
});

// A subagent of the terminal UI gets the main session's policies, marked
// unattended (executor.ts): its stream has no way to ask anyone. It was told
// "Permission denied by user" though nobody was asked.
describe("executeStreamedToolCalls for a subagent of the terminal UI", () => {
  const childPermissions: ToolPermissions = {
    policies: getDefaultToolPolicies(false),
    unattended: true,
  };
  const callOf = (
    id: string,
    name: string,
    args: Record<string, unknown>,
  ): PreprocessedToolCall => ({
    id,
    name,
    arguments: args,
    argumentsStr: JSON.stringify(args),
    startNotified: false,
    tool: { name } as Tool,
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    const actual = await vi.importActual<
      typeof import("../permissions/permissionChecker.js")
    >("../permissions/permissionChecker.js");
    vi.mocked(checkToolPermission).mockImplementation(
      actual.checkToolPermission,
    );
    vi.mocked(executeToolCall).mockResolvedValue("ok");
  });

  it("refuses a call that needs approval without asking, and runs the rest", async () => {
    // Nobody would answer: fail at once rather than wait
    const onToolPermissionRequest = vi.fn(() => {
      throw new Error("nobody is there to answer");
    });

    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [
        callOf("call_1", "Edit", {
          file_path: "a.ts",
          old_string: "a",
          new_string: "b",
        }),
        callOf("call_2", "Bash", { command: "rm -rf build" }),
        callOf("call_3", "Bash", { command: "git status" }),
        callOf("call_4", "Read", { filepath: "a.ts" }),
      ],
      { onToolPermissionRequest },
      false,
      undefined,
      async () => childPermissions,
    );

    expect(onToolPermissionRequest).not.toHaveBeenCalled();
    for (const entry of chatHistoryEntries.slice(0, 2)) {
      expect(entry).toMatchObject({
        status: "canceled",
        content: expect.stringContaining("isn't allowed in an unattended run"),
      });
    }
    expect(chatHistoryEntries.slice(2).map((e) => e.status)).toEqual([
      "done",
      "done",
    ]);
  });
});

// A subagent may change files, and an Edit computes the new file content when
// it is preprocessed, so the calls after a subagent are left for later
describe("preprocessStreamedToolCalls with Subagent calls", () => {
  const toolCall = (id: string, name: string) => ({
    id,
    name,
    arguments: {},
    argumentsStr: "{}",
    startNotified: false,
  });
  const editPreprocess = vi.fn(async () => ({ args: {} }));
  const subagentPreprocess = vi.fn(async () => ({ args: {} }));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAllAvailableTools).mockResolvedValue([
      { name: "Read" } as Tool,
      // The real Subagent tool definition, so the test follows its flag
      { ...SUBAGENT_TOOL_META, preprocess: subagentPreprocess },
      { name: "Edit", preprocess: editPreprocess } as unknown as Tool,
    ]);
  });

  it("leaves the calls after neighbouring Subagent calls unprocessed", async () => {
    const { preprocessedCalls, deferredCalls } =
      await preprocessStreamedToolCalls(true, [
        toolCall("call_1", "Read"),
        toolCall("call_2", "Subagent"),
        toolCall("call_3", "Subagent"),
        toolCall("call_4", "Edit"),
        toolCall("call_5", "Subagent"),
      ]);

    expect(preprocessedCalls.map((c) => c.id)).toEqual([
      "call_1",
      "call_2",
      "call_3",
    ]);
    expect(deferredCalls.map((c) => c.id)).toEqual(["call_4", "call_5"]);
    expect(editPreprocess).not.toHaveBeenCalled();
  });

  it("still leaves them when the last of the Subagent calls is invalid", async () => {
    // As the real one does for a subagent it doesn't know
    subagentPreprocess
      .mockResolvedValueOnce({ args: {} })
      .mockRejectedValueOnce(new Error("Unknown agent type"));
    const { preprocessedCalls, errorChatEntries, deferredCalls } =
      await preprocessStreamedToolCalls(true, [
        toolCall("call_1", "Subagent"),
        toolCall("call_2", "Subagent"),
        toolCall("call_3", "Edit"),
      ]);

    expect(preprocessedCalls.map((c) => c.id)).toEqual(["call_1"]);
    expect(errorChatEntries.map((e) => e.tool_call_id)).toEqual(["call_2"]);
    expect(deferredCalls.map((c) => c.id)).toEqual(["call_3"]);
    expect(editPreprocess).not.toHaveBeenCalled();
  });

  it("preprocesses every call when there is no Subagent call", async () => {
    const { preprocessedCalls, deferredCalls } =
      await preprocessStreamedToolCalls(true, [
        toolCall("call_1", "Read"),
        toolCall("call_2", "Edit"),
      ]);

    expect(preprocessedCalls.map((c) => c.id)).toEqual(["call_1", "call_2"]);
    expect(deferredCalls).toEqual([]);
    expect(editPreprocess).toHaveBeenCalledOnce();
  });
});

describe("capToolResult", () => {
  it("leaves normal results unchanged", () => {
    expect(capToolResult("short result")).toBe("short result");
  });

  it("respects CONTINUE_CLI_TOOL_RESULT_MAX_CHARS", () => {
    process.env.CONTINUE_CLI_TOOL_RESULT_MAX_CHARS = "100";
    try {
      expect(capToolResult("y".repeat(1000)).length).toBeLessThan(200);
    } finally {
      delete process.env.CONTINUE_CLI_TOOL_RESULT_MAX_CHARS;
    }
  });
});

// A subagent keeps its steps in its own history: every status, result and
// tool's live output goes to the writer it passes, never the main session's
describe("executeStreamedToolCalls for a run with its own history", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "allow" });
  });

  it("writes each call's progress and result through the run's writer", async () => {
    vi.mocked(executeToolCall).mockImplementation(async (call, options) => {
      if (call.id === "call_2") throw new Error("no such file");
      options?.showOutput?.("half of it");
      return "all of it";
    });
    const writeResult = vi.fn();

    await executeStreamedToolCalls(
      [readCall("call_1"), readCall("call_2")],
      undefined,
      false,
      undefined,
      undefined,
      writeResult,
    );

    const writesFor = (id: string) =>
      writeResult.mock.calls.filter(([callId]) => callId === id);
    expect(writesFor("call_1")).toEqual([
      ["call_1", "calling"],
      // Progress: shown, not stored
      ["call_1", "calling", "half of it", true],
      ["call_1", "done", "all of it"],
    ]);
    expect(writesFor("call_2")).toEqual([
      ["call_2", "calling"],
      ["call_2", "errored", "Error executing tool Read: no such file"],
    ]);
    expect(services.chatHistory.addToolResult).not.toHaveBeenCalled();
    expect(services.chatHistory.updateToolStatus).not.toHaveBeenCalled();
  });

  it("shows the main session's progress without storing it, and stores the result", async () => {
    vi.mocked(services.chatHistory.addToolResult).mockClear();
    vi.mocked(executeToolCall).mockImplementation(async (_call, options) => {
      options?.showOutput?.("half of it");
      return "all of it";
    });

    await executeStreamedToolCalls([readCall("call_1")], undefined, false);

    expect(vi.mocked(services.chatHistory.addToolResult).mock.calls).toEqual([
      ["call_1", "half of it", "calling", true],
      ["call_1", "all of it", "done"],
    ]);
  });

  it("writes a call that never ran through the run's writer", async () => {
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "exclude" });
    const writeResult = vi.fn();

    await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      true,
      undefined,
      undefined,
      writeResult,
    );

    expect(writeResult).toHaveBeenCalledWith(
      "call_1",
      "canceled",
      expect.any(String),
    );
    expect(services.chatHistory.addToolResult).not.toHaveBeenCalled();
  });
});

// A Subagent call starts a child whose calls count against the run's limits
describe("executeStreamedToolCalls and the run's limits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkToolPermission).mockReturnValue({ permission: "allow" });
  });

  it("gives each tool the run's budget in its run context", async () => {
    vi.mocked(executeToolCall).mockResolvedValue("ok");
    const budget = new AgentLoopBudget();

    await executeStreamedToolCalls(
      [readCall("call_1")],
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      budget,
    );

    expect(vi.mocked(executeToolCall).mock.calls[0][1]).toMatchObject({
      budget,
    });
  });

  // A subagent the call starts asks through it
  it("gives each tool the run's permission prompt in its run context", async () => {
    vi.mocked(executeToolCall).mockResolvedValue("ok");
    const onToolPermissionRequest = vi.fn();

    await executeStreamedToolCalls(
      [readCall("call_1")],
      { onToolPermissionRequest },
      false,
    );

    expect(vi.mocked(executeToolCall).mock.calls[0][1]).toMatchObject({
      onPermissionRequest: onToolPermissionRequest,
    });
  });
});
