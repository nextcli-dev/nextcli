import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { formatSubagentResult, SubagentStatus } from "@nextcli/subagent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { services } from "../services/index.js";
import { dropSubagents, subagentsEnded } from "../subagent/background.js";
import { startTestSubagent } from "../test-helpers/backgroundSubagent.js";
import { writeFileTool } from "../tools/writeFile.js";

import {
  applyRedo,
  applyUndo,
  beginTurnSnapshot,
  findUndoTarget,
  finishTurnSnapshot,
  planUndo,
} from "./turnSnapshot.js";

vi.mock("../util/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const user = (content: string): ChatHistoryItem => ({
  message: { role: "user", content },
  contextItems: [],
});
const assistant = (content: string): ChatHistoryItem => ({
  message: { role: "assistant", content },
  contextItems: [],
});

let root: string;

beforeEach(async () => {
  // .native expands Windows short names (RUNNER~1) like the snapshotter does
  const base = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "cn-undo-ui-")),
  );
  root = path.join(base, "repo");
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(path.join(root, "a.txt"), "a1\n");
  await services.snapshot.initialize({
    enabled: true,
    cwd: root,
    storeRoot: path.join(base, "store"),
  });
  await services.snapshot.settled();
  // Remote mode keeps the history in memory, without session files.
  await services.chatHistory.initialize(undefined, true);
});

async function runTurn(prompt: string, write: () => void | Promise<void>) {
  services.chatHistory.setHistory([
    ...services.chatHistory.getHistory(),
    user(prompt),
  ]);
  const turn = await beginTurnSnapshot();
  expect(turn).toBeDefined();
  await write();
  services.chatHistory.setHistory([
    ...services.chatHistory.getHistory(),
    assistant(`did ${prompt}`),
  ]);
  await finishTurnSnapshot(turn!);
}

describe("ignored files written by file tools", () => {
  const log = () => path.join(root, "debug.log");
  const writeLog = async (content: string) => {
    const { args } = await writeFileTool.preprocess!({
      filepath: log(),
      content,
    });
    await writeFileTool.run(args);
  };
  beforeEach(() => {
    writeFileSync(path.join(root, ".gitignore"), "*.log\n");
    writeFileSync(log(), "v1\n");
  });

  it("undoes a tool's edit to an ignored file", async () => {
    await runTurn("edit the log", async () => {
      await writeLog("agent\n");
    });
    const history = services.chatHistory.getHistory();
    expect(history[0].checkpoint?.roots[0]).toMatchObject({
      files: ["debug.log"],
      written: ["debug.log"],
    });

    const plan = await services.snapshot.planUndo(history, 0);
    expect(plan.plan.restore).toEqual(["debug.log"]);
    const undone = await applyUndo(history, plan, "code");
    expect(readFileSync(log(), "utf8")).toBe("v1\n");

    await applyRedo(undone.history ?? history);
    expect(readFileSync(log(), "utf8")).toBe("agent\n");
  });

  it("undoes every ignored file when two are written at the same time", async () => {
    const other = path.join(root, "trace.log");
    writeFileSync(other, "t1\n");
    await runTurn("edit both logs", async () => {
      const calls = await Promise.all(
        [log(), other].map((filepath) =>
          writeFileTool.preprocess!({ filepath, content: "agent\n" }),
        ),
      );
      await Promise.all(calls.map(({ args }) => writeFileTool.run(args)));
    });

    const history = services.chatHistory.getHistory();
    const plan = await services.snapshot.planUndo(history, 0);
    expect(plan.plan.restore.toSorted()).toEqual(["debug.log", "trace.log"]);
    await applyUndo(history, plan, "code");
    expect(readFileSync(log(), "utf8")).toBe("v1\n");
    expect(readFileSync(other, "utf8")).toBe("t1\n");
  });

  it("covers the write even if the turn never finished", async () => {
    services.chatHistory.setHistory([user("crash")]);
    const turn = await beginTurnSnapshot();
    await writeLog("agent\n");
    // The turn dies here: no end snapshot.
    const history = services.chatHistory.getHistory();
    expect(history[0].checkpoint?.roots[0].written).toEqual(["debug.log"]);
    expect(history[0].checkpoint?.roots[0].start).toBe(turn!.start);

    const plan = await services.snapshot.planUndo(history, 0);
    expect(plan.plan.conflicts).toEqual(["debug.log"]);
    await applyUndo(history, plan, "code");
    expect(readFileSync(log(), "utf8")).toBe("v1\n");
    await finishTurnSnapshot(turn!);
  });

  it("leaves the hook off between turns", async () => {
    await runTurn("noop", () => {});
    await writeLog("later\n");
    const [item] = services.chatHistory.getHistory();
    expect(item.checkpoint?.roots[0].written).toBeUndefined();
  });
});

describe("a background subagent that writes after its turn ended", () => {
  const file = (name: string) => path.join(root, name);
  const filesOf = (index: number) =>
    services.chatHistory.getHistory()[index].checkpoint?.roots[0].files;
  const writeLog = async (content: string) => {
    const { args } = await writeFileTool.preprocess!({
      filepath: file("debug.log"),
      content,
    });
    await writeFileTool.run(args);
  };
  const addReport = (subagent: ReturnType<typeof startTestSubagent>) => {
    subagent.report();
    return subagentsEnded();
  };

  beforeEach(() => {
    writeFileSync(file(".gitignore"), "*.log\n");
    writeFileSync(file("debug.log"), "v1\n");
  });
  afterEach(() => dropSubagents());

  it("is part of that turn, ignored files included", async () => {
    let subagent!: ReturnType<typeof startTestSubagent>;
    await runTurn("delegate", () => {
      subagent = startTestSubagent();
      writeFileSync(file("a.txt"), "a2\n");
    });
    expect(filesOf(0)).toEqual(["a.txt"]);

    writeFileSync(file("b.txt"), "b\n");
    await writeLog("agent\n");
    await addReport(subagent);

    // Waits until the files it wrote last are stored with the turn
    const plan = await planUndo(0);
    expect(filesOf(0)).toEqual(["a.txt", "b.txt", "debug.log"]);
    const history = services.chatHistory.getHistory();
    expect(plan.plan.conflicts).toEqual([]);
    await applyUndo(history, plan, "code");
    expect(readFileSync(file("debug.log"), "utf8")).toBe("v1\n");
    expect(existsSync(file("b.txt"))).toBe(false);

    // Nothing runs any more, so later writes are nobody's turn
    await writeLog("later\n");
    expect(filesOf(0)).toEqual(["a.txt", "b.txt", "debug.log"]);
  });

  it("is part of the next turn once that began", async () => {
    let subagent!: ReturnType<typeof startTestSubagent>;
    await runTurn("delegate", () => {
      subagent = startTestSubagent();
    });
    writeFileSync(file("between.txt"), "1\n");

    await runTurn("next", async () => {
      writeFileSync(file("during.txt"), "2\n");
      await addReport(subagent);
    });

    expect(filesOf(0)).toEqual(["between.txt"]);
    expect(filesOf(2)).toEqual(["during.txt"]);
  });

  it("whose report starts a turn adds that turn's files to the same message", async () => {
    await runTurn("delegate", () => writeFileSync(file("a.txt"), "a2\n"));
    const report = formatSubagentResult({
      name: "reader",
      status: SubagentStatus.Completed,
      report: "Done",
    });

    await runTurn(report, () => writeFileSync(file("b.txt"), "b\n"));

    const history = services.chatHistory.getHistory();
    expect(findUndoTarget(history)).toEqual({ fromIndex: 0 });
    expect(filesOf(0)).toEqual(["a.txt", "b.txt"]);
    expect(history[2].checkpoint).toBeUndefined();
  });
});

describe("turn snapshots in the chat", () => {
  it("stores the start, end and changed files on the user message", async () => {
    await runTurn("edit a", () =>
      writeFileSync(path.join(root, "a.txt"), "a2\n"),
    );
    const [item] = services.chatHistory.getHistory();
    expect(item.checkpoint?.roots).toEqual([
      expect.objectContaining({
        root,
        start: expect.any(String),
        end: expect.any(String),
        files: ["a.txt"],
      }),
    ]);
  });

  it("undoes the last turn with its conversation, and redoes it", async () => {
    await runTurn("first", () =>
      writeFileSync(path.join(root, "a.txt"), "a2\n"),
    );
    await runTurn("second", () =>
      writeFileSync(path.join(root, "b.txt"), "b\n"),
    );
    const history = services.chatHistory.getHistory();

    const target = findUndoTarget(history);
    expect(target).toEqual({ fromIndex: 2 });
    const plan = await services.snapshot.planUndo(history, 2);
    const undone = await applyUndo(history, plan, "code-and-conversation");
    expect(undone.history).toEqual(history.slice(0, 2));
    expect(undone.message).toMatch(/deleted 1 file/);
    expect(existsSync(path.join(root, "b.txt"))).toBe(false);
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("a2\n");

    const redone = await applyRedo(undone.history!);
    expect(redone.history).toEqual(history);
    expect(readFileSync(path.join(root, "b.txt"), "utf8")).toBe("b\n");
  });

  it("refuses redo after the conversation is replaced", async () => {
    await runTurn("first", () =>
      writeFileSync(path.join(root, "a.txt"), "a2\n"),
    );
    await runTurn("second", () =>
      writeFileSync(path.join(root, "b.txt"), "b\n"),
    );
    const history = services.chatHistory.getHistory();
    const plan = await services.snapshot.planUndo(history, 2);
    const undone = await applyUndo(history, plan, "code-and-conversation");
    const summary = {
      message: { role: "user" as const, content: "summary" },
      contextItems: [],
      conversationSummary: "summary",
    };
    expect(await applyRedo([summary])).toEqual({
      message: "Nothing to redo.",
    });
    expect(existsSync(path.join(root, "b.txt"))).toBe(false);
    expect(services.snapshot.getState().canRedo).toBe(false);
    expect(undone.history).toEqual(history.slice(0, 2));
  });

  it("still redoes after a system notice is appended", async () => {
    await runTurn("edit a", () =>
      writeFileSync(path.join(root, "a.txt"), "a2\n"),
    );
    const history = services.chatHistory.getHistory();
    const plan = await services.snapshot.planUndo(history, 0);
    const undone = await applyUndo(history, plan, "code-and-conversation");
    const withNotice = [
      ...(undone.history ?? []),
      {
        message: {
          role: "system" as const,
          content: "Use /redo to put them back.",
        },
        contextItems: [],
      },
    ];
    const redone = await applyRedo(withNotice);
    expect(redone.message).toMatch(/Re-applied/);
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("a2\n");
  });

  it("restores code only and keeps the conversation", async () => {
    await runTurn("edit a", () =>
      writeFileSync(path.join(root, "a.txt"), "a2\n"),
    );
    const history = services.chatHistory.getHistory();
    const plan = await services.snapshot.planUndo(history, 0);
    const undone = await applyUndo(history, plan, "code");
    expect(undone.history).toBeUndefined();
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("a1\n");
  });

  it("explains why there is nothing to undo", async () => {
    expect(findUndoTarget([user("x")])).toEqual({
      message: expect.stringMatching(/Nothing to undo/),
    });
    await services.snapshot.initialize({ enabled: false });
    await services.snapshot.settled();
    expect(findUndoTarget([user("x")])).toEqual({
      message: expect.stringMatching(/Undo is off: snapshots are turned off/),
    });
    expect(await applyRedo([])).toEqual({
      message: expect.stringMatching(/Redo is off/),
    });
  });
});
