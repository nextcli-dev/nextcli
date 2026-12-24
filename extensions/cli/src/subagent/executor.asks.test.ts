import { beforeEach, describe, expect, it, vi } from "vitest";

import { isToolOffered } from "../permissions/permissionChecker.js";
import { toolPermissionManager } from "../permissions/permissionManager.js";
import type {
  ToolPermissions,
  ToolPermissionsSource,
} from "../permissions/types.js";
import type { ToolResultWithStatus } from "../stream/streamChatResponse.helpers.js";
import type {
  StreamCallbacks,
  SubagentAsk,
} from "../stream/streamChatResponse.types.js";
import type { PreprocessedToolCall, Tool } from "../tools/types.js";

// The real Subagent tool, executor, tool execution and permission prompt.
// Only the child's model is scripted: it makes one Write call.
const { childStream, parent } = vi.hoisted(() => ({
  childStream: vi.fn(),
  parent: { permissions: { policies: [] } as ToolPermissions },
}));

vi.mock("../services/ServiceContainer.js", () => ({
  serviceContainer: { get: vi.fn().mockResolvedValue({}), set: vi.fn() },
}));

vi.mock("../services/index.js", () => ({
  services: {
    chatHistory: { isReady: () => true },
    systemMessage: { getSystemMessage: async () => "MAIN-SYSTEM" },
    toolPermissions: { getState: () => ({ currentMode: "normal" }) },
  },
  serviceContainer: { get: vi.fn(async () => parent) },
  SERVICE_NAMES: { TOOL_PERMISSIONS: "toolPermissions" },
}));

vi.mock("../session.js", () => ({
  getCurrentSession: () => ({ sessionId: "parent-session" }),
}));

vi.mock("./get-agents.js", () => ({
  getSubagent: () => ({
    model: {
      name: "reader",
      chatOptions: { baseSystemMessage: "You read files." },
    },
    llmApi: {},
  }),
  getAgentNames: () => ["reader"],
  generateSubagentToolDescription: () => "Starts a subagent",
}));

vi.mock("../tools/index.js", () => ({
  executeToolCall: vi.fn(async () => "written"),
  getAllAvailableTools: vi.fn(),
  validateToolCallArgsPresent: vi.fn(),
}));

vi.mock("../telemetry/telemetryService.js", () => ({
  telemetryService: { logToolResult: vi.fn() },
}));

vi.mock("../stream/streamChatResponse.js", () => ({
  streamChatResponse: childStream,
}));

const { executeStreamedToolCalls } = await import(
  "../stream/streamChatResponse.helpers.js"
);
const { executeToolCall } = await import("../tools/index.js");
const { subagentTool } = await import("../tools/subagent.js");

const writeCall: PreprocessedToolCall = {
  id: "child_1",
  name: "Write",
  arguments: { filepath: "notes.txt", content: "hello" },
  argumentsStr: '{"filepath":"notes.txt","content":"hello"}',
  startNotified: false,
  tool: { name: "Write" } as Tool,
};

const args = {
  description: "Take notes",
  prompt: "Write notes.txt",
  subagent_name: "reader",
};

/** What the child's Write call came to, and the permissions it ran under */
let childRun: {
  permissions: ToolPermissions;
  results: ToolResultWithStatus[];
};

beforeEach(() => {
  vi.mocked(executeToolCall).mockClear();
  // The main session asks before Write
  parent.permissions = { policies: [{ tool: "Write", permission: "ask" }] };
  childStream.mockReset();
  childStream.mockImplementation(async (...streamArgs: unknown[]) => {
    const controller = streamArgs[3] as AbortController;
    const callbacks = streamArgs[4] as StreamCallbacks;
    const getPermissions = streamArgs[6] as ToolPermissionsSource;
    const { chatHistoryEntries } = await executeStreamedToolCalls(
      [writeCall],
      callbacks,
      false,
      controller.signal,
      getPermissions,
      () => {},
    );
    childRun = {
      permissions: await getPermissions(),
      results: chatHistoryEntries,
    };
    // Its loop stores the answer, as the real one does
    (streamArgs[0] as unknown[]).push({
      message: { role: "assistant", content: "CHILD-ANSWER" },
      contextItems: [],
    });
    return "CHILD-ANSWER";
  });
});

describe("a subagent's call that needs approval", () => {
  it("is asked in the run's prompt, naming the subagent, and runs once approved", async () => {
    const asks: { toolName: string; subagent?: SubagentAsk }[] = [];
    const onPermissionRequest = vi.fn(
      (
        toolName: string,
        _toolArgs: unknown,
        requestId: string,
        _preview?: unknown,
        subagent?: SubagentAsk,
      ) => {
        asks.push({ toolName, subagent });
        toolPermissionManager.approveRequest(requestId);
      },
    );
    const tool = await subagentTool();

    const output = await tool.run(args, {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      onPermissionRequest,
    });

    expect(asks).toEqual([
      {
        toolName: "Write",
        subagent: { name: "reader", toolCallId: "call_1" },
      },
    ]);
    expect(executeToolCall).toHaveBeenCalledTimes(1);
    expect(childRun.results).toMatchObject([
      { tool_call_id: "child_1", status: "done", content: "written" },
    ]);
    // Someone can answer, so the child is offered the tools that ask
    expect(childRun.permissions.unattended).toBe(false);
    expect(isToolOffered("Write", childRun.permissions, false)).toBe(true);
    expect(output).toBe(
      "CHILD-ANSWER\n<task_metadata>\nstatus: completed\n</task_metadata>",
    );
  });

  it("hands the child the user's refusal", async () => {
    const tool = await subagentTool();

    const output = await tool.run(args, {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      onPermissionRequest: (_name, _toolArgs, requestId) => {
        toolPermissionManager.rejectRequest(requestId);
      },
    });

    expect(executeToolCall).not.toHaveBeenCalled();
    expect(childRun.results).toMatchObject([
      {
        tool_call_id: "child_1",
        status: "canceled",
        content: "Permission denied by user",
      },
    ]);
    expect(output).toContain("CHILD-ANSWER");
  });

  it("is refused without asking when the run has no prompt", async () => {
    const tool = await subagentTool();

    await tool.run(args, { toolCallId: "call_1", parallelToolCallCount: 1 });

    expect(executeToolCall).not.toHaveBeenCalled();
    expect(childRun.permissions.unattended).toBe(true);
    expect(isToolOffered("Write", childRun.permissions, false)).toBe(false);
    expect(childRun.results).toMatchObject([
      {
        status: "canceled",
        content: expect.stringContaining("isn't allowed in an unattended run"),
      },
    ]);
  });

  it("is refused without asking in an unattended run, even with a prompt", async () => {
    parent.permissions = { ...parent.permissions, unattended: true };
    const onPermissionRequest = vi.fn();
    const tool = await subagentTool();

    await tool.run(args, {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      onPermissionRequest,
    });

    expect(onPermissionRequest).not.toHaveBeenCalled();
    expect(executeToolCall).not.toHaveBeenCalled();
    expect(childRun.permissions.unattended).toBe(true);
    expect(childRun.results[0].content).toContain(
      "isn't allowed in an unattended run",
    );
  });
});
