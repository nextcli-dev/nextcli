import { beforeEach, describe, expect, it, vi } from "vitest";

import { isToolOffered } from "../permissions/permissionChecker.js";
import { toolPermissionManager } from "../permissions/permissionManager.js";
import type {
  ToolPermissions,
  ToolPermissionsSource,
} from "../permissions/types.js";
import type { ChildRun } from "../stream/runHistory.js";
import type { ToolResultWithStatus } from "../stream/streamChatResponse.helpers.js";
import type {
  StreamCallbacks,
  SubagentAsk,
} from "../stream/streamChatResponse.types.js";
import type { PreprocessedToolCall, Tool } from "../tools/types.js";

/** What the executor starts the child's run with */
interface ChildRunOptions {
  getPermissions: ToolPermissionsSource;
  child: ChildRun;
}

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
    systemMessage: { getSubagentSystemMessage: async () => "MAIN-SYSTEM" },
    toolPermissions: { getState: () => ({ currentMode: "normal" }) },
  },
  serviceContainer: { get: vi.fn(async () => parent) },
  SERVICE_NAMES: { TOOL_PERMISSIONS: "toolPermissions" },
}));

vi.mock("../session.js", () => ({
  getCurrentSession: () => ({ sessionId: "parent-session" }),
}));

vi.mock("./get-agents.js", () => ({
  listSubagents: () => [
    {
      definition: {
        name: "reader",
        description: "You read files.",
        prompt: "You read files.",
        model: "reader",
        readonly: false,
        disallowedTools: [],
        source: "config.yaml",
      },
      agent: { model: { name: "reader" }, llmApi: {} },
    },
  ],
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
    const { getPermissions, child } = streamArgs[5] as ChildRunOptions;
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
    // Its loop records the answer, as the real one does
    child.answer = "CHILD-ANSWER";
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
    const tool = (await subagentTool())!;

    const output = await tool.run(args, {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      onPermissionRequest,
    });

    expect(asks).toEqual([
      {
        toolName: "Write",
        subagent: {
          name: "reader",
          toolCallId: "call_1",
          task: args.description,
          background: false,
        },
      },
    ]);
    expect(executeToolCall).toHaveBeenCalledTimes(1);
    expect(childRun.results).toMatchObject([
      { tool_call_id: "child_1", status: "done", content: "written" },
    ]);
    // Someone can answer, so the child is offered the tools that ask
    expect(childRun.permissions.unattended).toBe(false);
    expect(isToolOffered("Write", childRun.permissions, false)).toBe(true);
    expect(output).toContain(
      '<subagent_result name="reader" status="completed">\nCHILD-ANSWER\n</subagent_result>',
    );
  });

  it("shows each of the child's calls under the Subagent call, without their output", async () => {
    const shown: string[] = [];
    const tool = (await subagentTool())!;

    await tool.run(args, {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      onPermissionRequest: (_name, _toolArgs, requestId) => {
        toolPermissionManager.approveRequest(requestId);
      },
      showOutput: (output) => shown.push(output),
    });

    expect(shown).toEqual(["● Write(notes.txt)", "● Write(notes.txt) ✓"]);
    expect(shown.join("\n")).not.toContain("written");
  });

  it("marks a refused call of the child in its progress", async () => {
    const shown: string[] = [];
    const tool = (await subagentTool())!;

    await tool.run(args, {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      onPermissionRequest: (_name, _toolArgs, requestId) => {
        toolPermissionManager.rejectRequest(requestId);
      },
      showOutput: (output) => shown.push(output),
    });

    expect(shown.at(-1)).toBe("● Write(notes.txt) ✗ refused");
  });

  // The child's own calls run in parallel, and end in any order
  it("marks each of the child's parallel calls of one tool as it ends", async () => {
    parent.permissions = { policies: [{ tool: "Read", permission: "allow" }] };
    const read = (id: string, filepath: string): PreprocessedToolCall => ({
      id,
      name: "Read",
      arguments: { filepath },
      argumentsStr: JSON.stringify({ filepath }),
      startNotified: false,
      tool: { name: "Read" } as Tool,
    });
    childStream.mockImplementationOnce(async (...streamArgs: unknown[]) => {
      await executeStreamedToolCalls(
        [read("read_a", "a.txt"), read("read_b", "b.txt")],
        streamArgs[4] as StreamCallbacks,
        false,
        (streamArgs[3] as AbortController).signal,
        (streamArgs[5] as ChildRunOptions).getPermissions,
        () => {},
      );
      (streamArgs[5] as ChildRunOptions).child.answer = "CHILD-ANSWER";
      return "CHILD-ANSWER";
    });
    // The second Read fails before the first one ends
    let secondEnded!: () => void;
    const second = new Promise<void>((resolve) => (secondEnded = resolve));
    vi.mocked(executeToolCall).mockImplementation(async (call) => {
      if (call.id === "read_a") {
        await second;
        return "a contents";
      }
      throw new Error("no such file");
    });
    const shown: string[] = [];
    const tool = (await subagentTool())!;

    await tool.run(args, {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      showOutput: (output) => {
        shown.push(output);
        if (output.includes("failed")) secondEnded();
      },
    });

    expect(shown.at(-1)).toBe("● Read(a.txt) ✓\n● Read(b.txt) ✗ failed");
  });

  it("shows the child's text as it streams, on one line", async () => {
    childStream.mockImplementationOnce(async (...streamArgs: unknown[]) => {
      const callbacks = streamArgs[4] as StreamCallbacks;
      callbacks.onContent?.("Looking at ");
      callbacks.onContent?.("a.txt");
      (streamArgs[5] as ChildRunOptions).child.answer = "CHILD-ANSWER";
      return "CHILD-ANSWER";
    });
    const shown: string[] = [];
    const tool = (await subagentTool())!;

    await tool.run(args, {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      showOutput: (output) => shown.push(output),
    });

    expect(shown).toEqual(["Looking at", "Looking at a.txt"]);
  });

  it("hands the child the user's refusal", async () => {
    const tool = (await subagentTool())!;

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
    const tool = (await subagentTool())!;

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
    const tool = (await subagentTool())!;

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
