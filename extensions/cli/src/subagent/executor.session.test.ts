import { beforeEach, describe, expect, it, vi } from "vitest";

import { services } from "../services/index.js";
import {
  AgentLoopBudget,
  AgentLoopLimitError,
} from "../stream/agentLoopLimits.js";
import type { ChildRun } from "../stream/runHistory.js";

import { noSubagentUsage } from "./usage.js";

// The real Subagent tool and executor; the child's stream is scripted
const { childStream } = vi.hoisted(() => ({ childStream: vi.fn() }));

vi.mock("../services/ServiceContainer.js", () => ({
  serviceContainer: { get: vi.fn().mockResolvedValue({}), set: vi.fn() },
}));

vi.mock("../services/index.js", () => ({
  services: {
    chatHistory: { isReady: () => true },
    systemMessage: {
      getSystemMessage: async () => "MAIN-SYSTEM",
      getSubagentSystemMessage: async () => "SUBAGENT-BASE",
    },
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

// The status bar and /context read the session's prompt and history while
// the child runs. The executor used to swap both for the child's.
describe("a subagent's run beside the main session", () => {
  beforeEach(() => {
    childStream.mockReset();
  });

  it("sends the child its own prompt and leaves the session's as they were", async () => {
    const { chatHistory, systemMessage } = services;
    const isReady = chatHistory.isReady;
    const getSystemMessage = systemMessage.getSystemMessage;
    let during: { prompt: string; ready: boolean } | undefined;
    let child: ChildRun | undefined;
    childStream.mockImplementationOnce(async (...args: unknown[]) => {
      child = (args[5] as { child: ChildRun }).child;
      during = {
        prompt: await services.systemMessage.getSystemMessage("normal"),
        ready: services.chatHistory.isReady(),
      };
      return "";
    });
    const tool = (await subagentTool())!;

    await tool.run(
      { description: "Read", prompt: "Read b.txt", subagent_name: "reader" },
      { toolCallId: "call_1", parallelToolCallCount: 1 },
    );

    expect(child).toEqual({
      systemMessage: "SUBAGENT-BASE\n\nYou read files.",
      // Its calls are tagged with the Subagent call and add up on it
      call: {
        name: "reader",
        toolCallId: "call_1",
        usage: { calls: 0, promptTokens: 0, completionTokens: 0, cost: 0 },
      },
    });
    expect(during).toEqual({ prompt: "MAIN-SYSTEM", ready: true });
    expect(services.chatHistory.isReady).toBe(isReady);
    expect(services.systemMessage.getSystemMessage).toBe(getSystemMessage);
  });

  it("keeps every item of the child's conversation for its transcript, across a compaction", async () => {
    const { executeSubAgent } = await import("./executor.js");
    const summary = {
      message: { role: "assistant", content: "SUMMARY" },
      contextItems: [],
    };
    const after = {
      message: { role: "assistant", content: "CHILD-ANSWER" },
      contextItems: [],
    };
    childStream.mockImplementationOnce(async (...streamArgs: unknown[]) => {
      const given = streamArgs[0] as unknown[];
      const child = (streamArgs[5] as { child: ChildRun }).child;
      // Before the compaction, in place; then on the compacted history
      given.push({
        message: { role: "assistant", content: "READ-A" },
        contextItems: [],
      });
      child.history = [summary, after] as ChildRun["history"];
      child.answer = "CHILD-ANSWER";
      return "CHILD-ANSWER";
    });

    const result = await executeSubAgent({
      definition: {
        name: "reader",
        description: "Read.",
        prompt: "Read.",
        model: "reader",
        readonly: false,
        disallowedTools: [],
        source: "config.yaml",
      },
      agent: { model: { name: "reader" }, llmApi: {} } as never,
      prompt: "Read b.txt",
      parentSessionId: "parent-session",
      usage: noSubagentUsage(),
      abortController: new AbortController(),
      toolCallId: "call_1",
    });

    expect(result.transcript.systemMessage).toBe("SUBAGENT-BASE\n\nRead.");
    expect(
      result.transcript.history.map((item) => item.message.content),
    ).toEqual(["Read b.txt", "READ-A", "SUMMARY", "CHILD-ANSWER"]);
  });

  // The child's calls count against the run that started it (PR 6)
  describe("at the run's limits", () => {
    const args = {
      description: "Read",
      prompt: "Read b.txt",
      subagent_name: "reader",
    };

    it("runs the child on the run's budget and reports the limit it reached", async () => {
      const budget = new AgentLoopBudget();
      let child: ChildRun | undefined;
      childStream.mockImplementationOnce(async (...streamArgs: unknown[]) => {
        child = (streamArgs[5] as { child: ChildRun }).child;
        // Its loop wrapped up at the limit and answered from what it had
        child.answer = "Read a.ts only";
        child.limitReached = "turns";
        return "Read a.ts only";
      });
      const tool = (await subagentTool())!;

      const output = await tool.run(args, {
        toolCallId: "call_1",
        parallelToolCallCount: 1,
        budget,
      });

      expect(child?.parentBudget).toBe(budget);
      expect(output).toContain(
        '<subagent_result name="reader" status="limit">\nRead a.ts only\n</subagent_result>',
      );
      expect(output).toContain(
        "<task_metadata>\nstatus: limit\nlimit: turns\n",
      );
    });

    it("reports the limit when the run has no call left for the child", async () => {
      childStream.mockRejectedValueOnce(
        new AgentLoopLimitError({
          limit: "cost",
          description: "cost limit of $1 (--max-cost)",
          stop: true,
        }),
      );
      const tool = (await subagentTool())!;

      const output = await tool.run(args, {
        toolCallId: "call_1",
        parallelToolCallCount: 1,
        budget: new AgentLoopBudget(),
      });

      expect(output).toContain(
        '<subagent_result name="reader" status="limit">\n\n</subagent_result>',
      );
      expect(output).toContain("<task_metadata>\nstatus: limit\nlimit: cost\n");
    });
  });
});
