import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandMenu } from "../attach/commands.js";
import { sessionCheckpointState } from "../checkpoint/state.js";
import * as compaction from "../compaction.js";
import { historyManager } from "../historyManager.js";
import { services } from "../services/index.js";
import { createSession, getSessionFilePath } from "../session.js";
import { messageQueue } from "../stream/messageQueue.js";
import {
  backgroundSubagents,
  dropSubagents,
  subagentsEnded,
} from "../subagent/background.js";
import { startTestSubagent } from "../test-helpers/backgroundSubagent.js";
import * as exit from "../util/exit.js";

import { runServeCommand } from "./serve.commands.js";
import * as helpers from "./serve.helpers.js";
import { serverTurns } from "./serve.turns.js";

let server: helpers.ServerState;

async function setup() {
  const session = createSession();
  await services.chatHistory.initialize(session, false);
  services.chatHistory.addUserMessage("Keep this history");
  server = { session, serverRunning: true } as helpers.ServerState;
  return server;
}

afterEach(() => {
  // Its turns listen to the subagents of the next test too
  server.serverRunning = false;
  dropSubagents();
  vi.restoreAllMocks();
  messageQueue.clear();
});

describe("serve session commands", () => {
  it("drops prepared summaries on clear and resume, keeping subsequent writes in the resumed chat", async () => {
    const state = await setup();
    const { sessionId } = state.session;
    const cancel: () => void = vi.fn();
    for (const command of ["clear", "resume"]) {
      const checkpoint = sessionCheckpointState();
      checkpoint.preparation = { cancel } as NonNullable<
        typeof checkpoint.preparation
      >;
      await runServeCommand(state, {
        command,
        arg: command === "resume" ? sessionId : "",
      });
      expect(sessionCheckpointState()).not.toBe(checkpoint);
      expect(sessionCheckpointState().preparation).toBeUndefined();
      expect(services.chatHistory.getSessionId()).toBe(state.session.sessionId);
    }
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(state.session.sessionId).toBe(sessionId);
    expect(state.session.history[0].message.content).toBe("Keep this history");
    services.chatHistory.addUserMessage("Continue here");
    expect(state.session.history.at(-1)?.message.content).toBe("Continue here");
  });

  it("holds queued input until a cancelled compaction has released the turn", async () => {
    const state = await setup();
    const turns = serverTurns(state);
    const summary = Promise.withResolvers<compaction.CompactionResult>();
    vi.spyOn(compaction, "compactChatHistory").mockReturnValue(summary.promise);
    const stream = vi
      .spyOn(helpers, "streamChatResponseWithInterruption")
      .mockResolvedValue("");
    vi.spyOn(exit, "updateAgentMetadata").mockResolvedValue(undefined);
    vi.spyOn(services.storageSync, "markAgentStatusUnread").mockResolvedValue(
      undefined,
    );
    const compact = turns.command(() =>
      runServeCommand(state, { command: "compact" }),
    );
    expect(state.isCompacting).toBe(true);
    await messageQueue.enqueueMessage("After compaction");
    await turns.run();
    expect(stream).not.toHaveBeenCalled();
    state.currentAbortController!.abort();
    summary.reject(new Error("aborted"));
    expect(await compact).toEqual({ message: "Compaction cancelled." });
    await vi.waitFor(() => expect(turns.busy).toBe(false));
    expect(state.isCompacting).toBe(false);
    expect(stream).toHaveBeenCalledOnce();
    expect(state.session.history.map((entry) => entry.message.content)).toEqual(
      ["Keep this history", "After compaction"],
    );
  });

  it("reads a report that came during a compaction in the turn after it", async () => {
    const state = await setup();
    const turns = serverTurns(state);
    const summary = Promise.withResolvers<compaction.CompactionResult>();
    vi.spyOn(compaction, "compactChatHistory").mockReturnValue(summary.promise);
    const stream = vi
      .spyOn(helpers, "streamChatResponseWithInterruption")
      .mockResolvedValue("");
    vi.spyOn(exit, "updateAgentMetadata").mockResolvedValue(undefined);
    vi.spyOn(services.storageSync, "markAgentStatusUnread").mockResolvedValue(
      undefined,
    );
    const compact = turns.command(() =>
      runServeCommand(state, { command: "compact" }),
    );
    startTestSubagent().report("LATE-REPORT");
    await subagentsEnded();
    expect(stream).not.toHaveBeenCalled();

    summary.resolve({
      compactedHistory: [
        {
          message: { role: "assistant", content: "Summary" },
          contextItems: [],
          conversationSummary: "Summary",
        },
      ],
      compactionIndex: 0,
      compactionContent: "Summary",
      omittedMessages: 0,
      shortenedOutputs: 0,
    });
    await compact;
    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce());

    expect(
      services.chatHistory.getHistory().map(({ message }) => message.content),
    ).toEqual(["Summary", expect.stringContaining("LATE-REPORT")]);
    await vi.waitFor(() => expect(turns.busy).toBe(false));
  });

  it("resumes a saved chat that is older than the 100 most recent sessions", async () => {
    const state = await setup();
    const oldId = "older-than-the-list";
    historyManager.save({
      sessionId: oldId,
      title: "Older chat",
      workspaceDirectory: process.cwd(),
      history: [
        {
          message: { role: "user", content: "Saved before the others" },
          contextItems: [],
        },
      ],
    });
    for (let i = 0; i < 100; i++) {
      historyManager.save({
        sessionId: `recent-${i}`,
        title: `Recent ${i}`,
        workspaceDirectory: process.cwd(),
        history: [
          {
            message: { role: "user", content: `Recent ${i}` },
            contextItems: [],
          },
        ],
      });
    }
    expect(
      historyManager
        .list({ workspaceDirectory: process.cwd(), limit: 100 })
        .some((session) => session.sessionId === oldId),
    ).toBe(false);
    await expect(
      runServeCommand(state, { command: "resume", arg: oldId }),
    ).resolves.toEqual({ message: "Resumed Older chat" });
    expect(state.session.sessionId).toBe(oldId);
    expect(state.session.history[0].message.content).toBe(
      "Saved before the others",
    );
    await expect(
      runServeCommand(state, { command: "resume", arg: "missing-session" }),
    ).rejects.toThrow(/Session not found in this workspace/);
  });

  it("refuses a chat of another workspace or without messages, and stops no subagent for it", async () => {
    const state = await setup();
    const { sessionId } = state.session;
    const message = { role: "user" as const, content: "Saved" };
    historyManager.save({
      sessionId: "other-workspace",
      title: "Other workspace",
      workspaceDirectory: "/other/project",
      history: [{ message, contextItems: [] }],
    });
    historyManager.save({
      sessionId: "no-messages",
      title: "No messages",
      workspaceDirectory: process.cwd(),
      history: [],
    });
    const subagent = startTestSubagent();

    const menu = await runServeCommand(state, { command: "resume" });
    const offered = (menu as CommandMenu).choices.map(({ value }) => value);
    expect(offered).toContain(sessionId);
    expect(offered).not.toContain("other-workspace");
    for (const arg of ["other-workspace", "no-messages"]) {
      await expect(
        runServeCommand(state, { command: "resume", arg }),
      ).rejects.toThrow("Session not found in this workspace.");
    }

    expect(state.session.sessionId).toBe(sessionId);
    expect(services.chatHistory.getSessionId()).toBe(sessionId);
    expect(subagent.controller.signal.aborted).toBe(false);
    subagent.report("STILL-HERE");
    await subagentsEnded();
    expect(backgroundSubagents()).toHaveLength(1);
  });

  it("reports on the session without the host's paths, except the working directory", async () => {
    const state = await setup();
    const configPath = "/home/someone/.continue/config.yaml";
    vi.spyOn(services.config, "getState").mockReturnValue({
      config: { name: "Team config", version: "1.0.0" },
      configPath,
    });

    const { report } = (await runServeCommand(state, {
      command: "info",
    })) as { report: string };

    expect(report).toContain(state.session.sessionId);
    expect(report).toContain("Team config");
    expect(report).toContain(process.cwd());
    expect(report).toContain("Usage:");
    for (const path of [
      configPath,
      getSessionFilePath(),
      process.execPath,
      process.argv[1],
    ]) {
      expect(report).not.toContain(path);
    }
    expect(report).not.toContain("Diagnostic Info");
  });
});
