import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as compaction from "../compaction.js";
import { historyManager } from "../historyManager.js";
import { services } from "../services/index.js";
import { createSession } from "../session.js";
import { messageQueue } from "../stream/messageQueue.js";
import {
  backgroundSubagents,
  dropSubagents,
  subagentsEnded,
} from "../subagent/background.js";
import { startTestSubagent } from "../test-helpers/backgroundSubagent.js";
import {
  beginTurnSnapshot,
  finishTurnSnapshot,
  planUndo,
} from "../undo/turnSnapshot.js";
import * as exit from "../util/exit.js";

import { runServeCommand } from "./serve.commands.js";
import * as helpers from "./serve.helpers.js";
import { serverTurns } from "./serve.turns.js";
import { getUndoState, previewUndo, redo, undo } from "./serve.undo.js";

let base: string;
const file = (name = "a.txt") => join(base, "repo", name);
const contents = () => readFileSync(file(), "utf8");
const latest = () => ({ id: getUndoState().choices.at(-1)!.id });

beforeEach(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "cn-serve-undo-")));
  const cwd = join(base, "repo");
  execFileSync("git", ["init", "-q", cwd]);
  writeFileSync(file(), "original");
  await services.chatHistory.initialize(createSession(), true);
  await services.snapshot.initialize({
    enabled: true,
    cwd,
    storeRoot: join(base, "store"),
  });
});

afterEach(async () => {
  dropSubagents();
  messageQueue.clear();
  vi.restoreAllMocks();
  await services.snapshot.settled();
  await services.snapshot.initialize({ enabled: false });
  rmSync(base, { recursive: true, force: true });
});

async function edit(content = "agent") {
  services.chatHistory.addUserMessage(`write ${content}`);
  const turn = await beginTurnSnapshot();
  writeFileSync(file(), content);
  services.chatHistory.addAssistantMessage("done");
  await finishTurnSnapshot(turn!);
}

describe("serve restore choices", () => {
  it("captures even the startup and interrupted turns and restores an older choice", async () => {
    const state = {
      session: createSession(),
      serverRunning: true,
    } as helpers.ServerState;
    const turns = serverTurns(state);
    vi.spyOn(exit, "updateAgentMetadata").mockResolvedValue(undefined);
    vi.spyOn(services.storageSync, "markAgentStatusUnread").mockResolvedValue(
      undefined,
    );
    vi.spyOn(helpers, "streamChatResponseWithInterruption")
      .mockImplementationOnce(async () => {
        writeFileSync(file(), "agent");
        services.chatHistory.addAssistantMessage("done");
        return "";
      })
      .mockImplementationOnce(async () => {
        writeFileSync(file("new.txt"), "created");
        throw new DOMException("Paused", "AbortError");
      });
    await messageQueue.enqueueMessage("first");
    await messageQueue.enqueueMessage("second");
    await turns.run();
    state.serverRunning = false;

    const history = services.chatHistory.getHistory();
    expect(history[2].checkpoint?.roots[0].files).toEqual(["new.txt"]);
    const stateBefore = getUndoState();
    expect(stateBefore.choices.map((choice) => choice.fromIndex)).toEqual([
      0, 2,
    ]);
    expect(getUndoState()).toEqual(stateBefore);
    const preview = await previewUndo({ id: stateBefore.choices[0].id });
    expect(preview).toEqual({
      id: expect.any(String),
      fromIndex: 0,
      turns: 2,
      plan: {
        restore: ["a.txt"],
        delete: ["new.txt"],
        conflicts: [],
        skipped: [],
      },
    });
    expect(JSON.stringify([stateBefore, preview])).not.toContain(base);
    expect(contents()).toBe("agent");
    expect(
      await undo({ id: preview.id, mode: "code-and-conversation" }),
    ).toMatch(/Restored 1 file/);
    expect(contents()).toBe("original");
    expect(existsSync(file("new.txt"))).toBe(false);
    expect(services.chatHistory.getHistory()).toEqual([]);
    const id = getUndoState().redoId;
    await expect(redo({ id: "other" })).rejects.toThrow(/stale/);
    await expect(redo({ id })).resolves.toMatch(/Re-applied/);
    expect(services.chatHistory.getHistory()).toEqual(history);
    expect(contents()).toBe("agent");
    expect(existsSync(file("new.txt"))).toBe(true);
    await expect(redo({ id })).rejects.toThrow(/Nothing to redo/);
  });

  it("accepts only a preview ID and a valid mode, never targets, and consumes the ID once", async () => {
    await edit();
    const choice = latest();
    const { id } = await previewUndo(choice);
    const mode = "code";
    await expect(undo({ ...choice, mode })).rejects.toThrow(/stale/);
    await expect(undo({ id, mode: "everything" })).rejects.toThrow(/mode/);
    await expect(
      undo({ id, mode, targets: [{ path: "a.txt" }] }),
    ).rejects.toThrow(/Invalid/);
    await expect(previewUndo({ fromIndex: 0 })).rejects.toThrow(/Invalid/);
    expect(contents()).toBe("agent");
    await undo({ id, mode });
    expect(contents()).toBe("original");
    expect(services.chatHistory.getHistory()).toHaveLength(2);
    await expect(undo({ id, mode })).rejects.toThrow(/stale/);
    const redoId = getUndoState().redoId;
    await expect(redo({ id: redoId, path: "a.txt" })).rejects.toThrow(
      /Invalid/,
    );
    await redo({ id: redoId });
    expect(contents()).toBe("agent");
    expect(services.chatHistory.getHistory()).toHaveLength(2);
  });

  it("expires the previous redo ID when another code-only restore remains", async () => {
    await edit("first");
    await edit("second");
    for (const index of [1, 0]) {
      const choice = getUndoState().choices[index];
      const { id } = await previewUndo({ id: choice.id });
      await undo({ id, mode: "code" });
    }
    const restoring = redo({ id: getUndoState().redoId });
    const polled = getUndoState().redoId;
    await restoring;
    expect(contents()).toBe("first");
    await expect(redo({ id: polled })).rejects.toThrow(/stale/);
    await redo({ id: getUndoState().redoId });
    expect(contents()).toBe("second");
  });

  it("rejects a changed conversation or a new file conflict until previewed again", async () => {
    await edit();
    const choice = latest();
    const first = await previewUndo(choice);
    services.chatHistory.setHistory(services.chatHistory.getHistory());
    await expect(previewUndo(choice)).rejects.toThrow(/stale/);
    await expect(undo({ id: first.id, mode: "code" })).rejects.toThrow(/stale/);
    const second = await previewUndo(latest());
    writeFileSync(file(), "mine");
    await expect(undo({ id: second.id, mode: "code" })).rejects.toThrow(
      /stale/,
    );
    expect(contents()).toBe("mine");
    const third = await previewUndo(latest());
    expect(third.plan.conflicts).toEqual(["a.txt"]);
    await undo({ id: third.id, mode: "code" });
    const id = getUndoState().redoId;
    await edit("next");
    await expect(redo({ id })).rejects.toThrow(/Nothing to redo/);
    expect(contents()).toBe("next");
  });

  it("refuses a running subagent, waits for its final write and drops the unread report", async () => {
    const subagent = startTestSubagent();
    await edit();
    await expect(previewUndo({})).rejects.toThrow(/subagents/);
    await expect(undo({})).rejects.toThrow(/subagents/);
    await expect(redo({})).rejects.toThrow(/subagents/);
    writeFileSync(file("late.txt"), "late");
    subagent.report();
    await subagentsEnded();
    const preview = await previewUndo(latest());
    expect(preview.plan.delete).toEqual(["late.txt"]);
    await expect(undo({ id: preview.id, mode: "code" })).resolves.toMatch(
      /1 unread/,
    );
    expect(existsSync(file("late.txt"))).toBe(false);
    expect(backgroundSubagents()).toEqual([]);
  });

  it("still covers the files a subagent wrote last when it ends during a compaction", async () => {
    services.chatHistory.addUserMessage("delegate");
    const turn = await beginTurnSnapshot();
    const subagent = startTestSubagent();
    await finishTurnSnapshot(turn!);
    const summarized = Promise.withResolvers<compaction.CompactionResult>();
    vi.spyOn(compaction, "compactChatHistory").mockReturnValue(
      summarized.promise,
    );
    const state = { session: createSession() } as helpers.ServerState;
    const kept = services.chatHistory.getHistory();
    const compact = runServeCommand(state, { command: "compact" });

    writeFileSync(file("late.txt"), "late");
    subagent.report();
    await planUndo(0);
    // A checkpoint keeps the newest messages after its summary
    const summary = {
      message: { role: "assistant" as const, content: "summary" },
      contextItems: [],
      conversationSummary: "summary",
    };
    summarized.resolve({
      compactedHistory: [summary, ...kept],
      compactionIndex: 0,
      compactionContent: "summary",
      omittedMessages: 0,
      shortenedOutputs: 0,
    });
    await compact;

    expect(await previewUndo(latest())).toMatchObject({
      plan: { delete: ["late.txt"] },
    });
  });

  it.each([
    { command: "clear", arg: "" },
    { command: "resume", arg: "another-chat" },
  ])("has nothing to redo in the chat after /$command", async (next) => {
    historyManager.save({
      sessionId: "another-chat",
      title: "Another chat",
      workspaceDirectory: process.cwd(),
      history: [
        { message: { role: "user", content: "Another" }, contextItems: [] },
      ],
    });
    await edit();
    const preview = await previewUndo(latest());
    await undo({ id: preview.id, mode: "code-and-conversation" });
    const { redoId } = getUndoState();
    expect(redoId).toBeTruthy();

    await runServeCommand(
      { session: createSession() } as helpers.ServerState,
      next,
    );

    expect(getUndoState().redoId).toBeUndefined();
    await expect(redo({ id: redoId })).rejects.toThrow(/Nothing to redo/);
    expect(contents()).toBe("original");
  });

  it("clears redo after compact so undone turns cannot be spliced onto the summary", async () => {
    await edit("first");
    await edit("second");
    const preview = await previewUndo(latest());
    await undo({ id: preview.id, mode: "code-and-conversation" });
    expect(getUndoState().redoId).toBeTruthy();
    expect(contents()).toBe("first");

    const summary = {
      message: { role: "user" as const, content: "summary" },
      contextItems: [],
      conversationSummary: "summary",
    };
    vi.spyOn(compaction, "compactChatHistory").mockResolvedValue({
      compactedHistory: [summary],
      compactionIndex: 0,
      compactionContent: "summary",
      omittedMessages: 0,
      shortenedOutputs: 0,
    });
    const state = {
      session: createSession(),
      serverRunning: true,
      model: {},
      llmApi: {},
    } as helpers.ServerState;
    await expect(
      runServeCommand(state, { command: "compact" }),
    ).resolves.toEqual({ message: expect.stringMatching(/compacted/i) });
    expect(getUndoState().redoId).toBeUndefined();
    expect(getUndoState().redoMessage).toMatch(/Nothing to redo/);
    await expect(redo({ id: "stale" })).rejects.toThrow(/Nothing to redo/);
    expect(services.chatHistory.getHistory()).toEqual([summary]);
    expect(contents()).toBe("first");
  });

  it("keeps redo when compaction is cancelled", async () => {
    await edit();
    const preview = await previewUndo(latest());
    await undo({ id: preview.id, mode: "code-and-conversation" });
    const redoId = getUndoState().redoId;
    const pending = Promise.withResolvers<compaction.CompactionResult>();
    vi.spyOn(compaction, "compactChatHistory").mockReturnValue(pending.promise);
    const state = {
      session: createSession(),
      serverRunning: true,
      model: {},
      llmApi: {},
      currentAbortController: null,
      isCompacting: false,
    } as helpers.ServerState;
    const compact = runServeCommand(state, { command: "compact" });
    await vi.waitFor(() => expect(state.isCompacting).toBe(true));
    state.currentAbortController!.abort();
    pending.reject(new Error("aborted"));
    await expect(compact).resolves.toEqual({
      message: "Compaction cancelled.",
    });
    expect(getUndoState().redoId).toBe(redoId);
    await redo({ id: redoId });
    expect(contents()).toBe("agent");
  });

  it("refuses redo when the conversation no longer matches the undo", async () => {
    await edit("first");
    await edit("second");
    const preview = await previewUndo(latest());
    await undo({ id: preview.id, mode: "code-and-conversation" });
    const summary = {
      message: { role: "user" as const, content: "summary" },
      contextItems: [],
      conversationSummary: "summary",
    };
    services.chatHistory.compact([summary], 0);
    expect(getUndoState().redoId).toBeUndefined();
    await expect(redo({ id: "stale" })).rejects.toThrow(/Nothing to redo/);
    expect(services.chatHistory.getHistory()).toEqual([summary]);
    expect(contents()).toBe("first");
  });

  it("explains empty history and disabled snapshots without offering a choice", async () => {
    await services.snapshot.settled();
    expect(getUndoState()).toMatchObject({
      choices: [],
      message: expect.stringMatching(/Nothing to undo/),
    });
    await services.snapshot.initialize({ enabled: false });
    expect(getUndoState().choices).toEqual([]);
    await expect(undo({})).rejects.toThrow(/Undo is off/);
    await expect(redo({})).rejects.toThrow(/Redo is off/);
  });
});
