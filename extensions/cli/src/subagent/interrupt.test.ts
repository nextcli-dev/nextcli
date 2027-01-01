import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChildRun } from "../stream/runHistory.js";
import type { ToolRunContext } from "../tools/types.js";

// The real Subagent tool and executor; the child's stream is scripted
const { childStream } = vi.hoisted(() => ({ childStream: vi.fn() }));

vi.mock("../services/ServiceContainer.js", () => ({
  serviceContainer: { get: vi.fn().mockResolvedValue({}), set: vi.fn() },
}));

vi.mock("../services/index.js", () => ({
  services: {
    chatHistory: { isReady: () => true, addToolResult: vi.fn() },
    systemMessage: { getSubagentSystemMessage: async () => "MAIN-SYSTEM" },
    toolPermissions: { getState: () => ({ currentMode: "normal" }) },
  },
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

vi.mock("../stream/streamChatResponse.helpers.js", () => ({
  readSessionPermissions: async () => ({ policies: [] }),
}));

vi.mock("../stream/streamChatResponse.js", () => ({
  streamChatResponse: childStream,
}));

const { subagentTool } = await import("../tools/subagent.js");

const args = {
  description: "Read a file",
  prompt: "Read b.txt",
  subagent_name: "reader",
};

/** The child's controller, once its stream starts */
function childStarts(): Promise<AbortController> {
  return new Promise((resolve) => {
    childStream.mockImplementationOnce(
      async (_history, _model, _llmApi, controller: AbortController) => {
        resolve(controller);
        // As the real stream: an abort ends it with the text written so far
        await new Promise((stopped) =>
          controller.signal.addEventListener("abort", stopped),
        );
        return "Found two files so far";
      },
    );
  });
}

describe("interrupting a turn while its subagent runs", () => {
  let turn: AbortController;
  let context: ToolRunContext;

  beforeEach(() => {
    childStream.mockReset();
    turn = new AbortController();
    context = {
      toolCallId: "call_1",
      parallelToolCallCount: 1,
      signal: turn.signal,
    };
  });

  it("stops the child at once and returns what it had written", async () => {
    const started = childStarts();
    const tool = (await subagentTool())!;
    const run = tool.run(args, context);
    const child = await started;

    turn.abort();
    try {
      // Its model call and its tools get this signal
      expect(child.signal.aborted).toBe(true);
    } finally {
      // Without the fix nothing stops the child: end it
      child.abort();
    }

    const output = await run;
    expect(output).toContain(
      '<subagent_result name="reader" status="interrupted">\nFound two files so far\n</subagent_result>',
    );
    expect(output).toContain("<task_metadata>\nstatus: interrupted\n");
  });

  it("reports an interrupted child whose stream throws as interrupted", async () => {
    let child!: AbortController;
    childStream.mockImplementationOnce(
      async (_history, _model, _llmApi, controller: AbortController) => {
        child = controller;
        turn.abort();
        throw new Error("Request aborted");
      },
    );
    const tool = (await subagentTool())!;

    const output = await tool.run(args, context);

    expect(child.signal.aborted).toBe(true);
    expect(output).toContain(
      '<subagent_result name="reader" status="interrupted">\n\n</subagent_result>',
    );
  });

  it("reports a child that fails on its own as failed", async () => {
    childStream.mockRejectedValueOnce(new Error("Model not found"));
    const tool = (await subagentTool())!;

    const output = await tool.run(args, context);

    // The main session's model learns why
    expect(output).toContain(
      "<task_metadata>\nstatus: failed\nerror: Model not found\n",
    );
  });

  it("leaves a child that has ended alone, and reports it completed", async () => {
    let child!: AbortController;
    childStream.mockImplementationOnce(async (...streamArgs: unknown[]) => {
      child = streamArgs[3] as AbortController;
      (streamArgs[5] as { child: ChildRun }).child.answer = "Two files";
      return "Two files";
    });
    const tool = (await subagentTool())!;

    const output = await tool.run(args, context);
    turn.abort();

    expect(child.signal.aborted).toBe(false);
    expect(output).toContain(
      '<subagent_result name="reader" status="completed">\nTwo files\n</subagent_result>',
    );
  });
});
