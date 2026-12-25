import { beforeEach, describe, expect, it, vi } from "vitest";

import { services } from "../services/index.js";
import {
  AgentLoopBudget,
  AgentLoopLimitError,
} from "../stream/agentLoopLimits.js";
import type { ChildRun } from "../stream/runHistory.js";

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
      child = args[8] as ChildRun;
      during = {
        prompt: await services.systemMessage.getSystemMessage("normal"),
        ready: services.chatHistory.isReady(),
      };
      return "";
    });
    const tool = await subagentTool();

    await tool.run(
      { description: "Read", prompt: "Read b.txt", subagent_name: "reader" },
      { toolCallId: "call_1", parallelToolCallCount: 1 },
    );

    expect(child).toEqual({
      systemMessage: "SUBAGENT-BASE\n\nYou read files.",
    });
    expect(during).toEqual({ prompt: "MAIN-SYSTEM", ready: true });
    expect(services.chatHistory.isReady).toBe(isReady);
    expect(services.systemMessage.getSystemMessage).toBe(getSystemMessage);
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
        child = streamArgs[8] as ChildRun;
        // Its loop wrapped up at the limit and answered from what it had
        child.answer = "Read a.ts only";
        child.limitReached = "turns";
        return "Read a.ts only";
      });
      const tool = await subagentTool();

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
      const tool = await subagentTool();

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
