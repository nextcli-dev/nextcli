import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChildRun } from "../stream/runHistory.js";
import type { StreamCallbacks } from "../stream/streamChatResponse.types.js";
import { abortAll, resetAbortRegistryForTests } from "../util/abortRegistry.js";

import {
  hasBackgroundSubagents,
  runningSubagents,
  stopSubagents,
  takeReports,
  waitForSubagents,
} from "./background.js";
import { configureMaxSubagents } from "./slots.js";
import { writeSubagentTranscript } from "./transcript.js";
import { subagentsSaved } from "./unsaved.js";

// The real Subagent and StopSubagent tools; the subagents' streams are scripted
const { childStream, definition } = vi.hoisted(() => ({
  childStream: vi.fn(),
  definition: { background: false },
}));

vi.mock("../services/ServiceContainer.js", () => ({
  serviceContainer: { get: vi.fn().mockResolvedValue({}), set: vi.fn() },
}));
vi.mock("../services/index.js", () => ({
  services: {
    systemMessage: { getSubagentSystemMessage: async () => "MAIN-SYSTEM" },
    toolPermissions: { getState: () => ({ currentMode: "normal" }) },
  },
}));
vi.mock("../session.js", () => ({
  getCurrentSession: () => ({ sessionId: "parent-session" }),
  getSessionDir: () => "",
}));
vi.mock("./transcript.js", () => ({ writeSubagentTranscript: vi.fn() }));
vi.mock("./get-agents.js", () => ({
  listSubagents: () => [
    {
      definition: {
        name: "reader",
        description: "You read files.",
        prompt: "You read files.",
        readonly: false,
        disallowedTools: [],
        source: "config.yaml",
        background: definition.background,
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

const { offersBackgroundSubagents, subagentTool } = await import(
  "../tools/subagent.js"
);
const { stopSubagentTool } = await import("../tools/stopSubagent.js");

/** Ends a running subagent, by its task: with an answer, or as a failure */
let end: Record<string, (error?: Error) => void>;
let turn: AbortController;
const showOutput = vi.fn();

const context = (toolCallId: string) => ({
  toolCallId,
  parallelToolCallCount: 1,
  signal: turn.signal,
  showOutput,
});

/** A Subagent call of the turn, where the run offers background subagents */
async function call(task: string, background?: boolean, offered = true) {
  const tool = (await subagentTool(offered))!;
  return tool.run(
    { description: task, prompt: task, subagent_name: "reader", background },
    context(task),
  );
}

/** The id the call returned */
const idOf = (result: string) => /subagent_\d+/.exec(result)![0];
const haveStarted = (...tasks: string[]) =>
  vi.waitFor(() => expect(Object.keys(end)).toEqual(tasks));
const reportCame = () =>
  vi.waitFor(() => expect(runningSubagents()).toEqual([]));

beforeEach(() => {
  end = {};
  turn = new AbortController();
  definition.background = false;
  showOutput.mockClear();
  vi.mocked(writeSubagentTranscript).mockClear();
  childStream.mockReset();
  childStream.mockImplementation(async (...args: unknown[]) => {
    const [history, , , controller] = args as [
      { message: { content: string } }[],
      unknown,
      unknown,
      AbortController,
    ];
    const task = history[0].message.content;
    (args[4] as StreamCallbacks).onContent!(`Working on ${task}`);
    await new Promise<void>((resolve, reject) => {
      end[task] = (error) => (error ? reject(error) : resolve());
      // As the real stream: an abort ends it with the text written so far
      controller.signal.addEventListener("abort", () => resolve());
    });
    (args[8] as ChildRun).answer = `ANSWER ${task}`;
    return controller.signal.aborted ? `PARTIAL ${task}` : `ANSWER ${task}`;
  });
});

afterEach(async () => {
  await stopSubagents();
  takeReports();
  configureMaxSubagents();
  resetAbortRegistryForTests();
});

describe("a background Subagent call", () => {
  it("returns an id at once, and its report is there to take once", async () => {
    const result = await call("a", true);
    const id = idOf(result);

    expect(result).toContain(`Running in the background as ${id}.`);
    expect(runningSubagents()).toEqual([{ id, name: "reader", task: "a" }]);
    expect(takeReports()).toEqual([]);

    await haveStarted("a");
    end.a();
    await reportCame();
    expect(hasBackgroundSubagents()).toBe(true);
    const [report] = takeReports();
    expect(report).toContain("ANSWER a");
    expect(report).toContain(`status: completed\nid: ${id}\ntask: a\n`);
    expect(takeReports()).toEqual([]);
    expect(hasBackgroundSubagents()).toBe(false);
    // Its call has its result already: progress would replace it
    expect(showOutput).not.toHaveBeenCalled();
  });

  it("is made for a subagent whose definition asks for it", async () => {
    definition.background = true;

    expect(await call("a")).toContain("Running in the background");
  });

  it("waits where the run doesn't offer the background", async () => {
    definition.background = true;
    const result = call("a", true, false);

    await haveStarted("a");
    expect(hasBackgroundSubagents()).toBe(false);
    expect(showOutput).toHaveBeenCalledWith("Working on a");
    end.a();
    expect(await result).toContain("ANSWER a");
  });

  it("reports a failure", async () => {
    await call("a", true);
    await haveStarted("a");
    end.a(new Error("Model not found"));
    await reportCame();

    expect(takeReports()[0]).toContain("status: failed");
  });

  it("goes on when the turn is interrupted, and stops when cn exits", async () => {
    await call("a", true);
    await haveStarted("a");

    turn.abort();
    expect(runningSubagents()).toHaveLength(1);

    abortAll();
    await reportCame();
    expect(takeReports()[0]).toContain("status: interrupted");
  });

  it.each([
    ["in the background", true],
    ["waited for", false],
  ])("is saved as interrupted before cn exits: %s", async (_, background) => {
    void call("a", background);
    await haveStarted("a");

    abortAll();
    if (!background) turn.abort();
    await subagentsSaved();

    expect(writeSubagentTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "a", status: "interrupted" }),
    );
  });

  it("takes a slot, and never starts when it is stopped before it gets one", async () => {
    configureMaxSubagents("1");
    await call("a", true);
    await call("b", true);
    await haveStarted("a");

    await stopSubagents();

    expect(Object.keys(end)).toEqual(["a"]);
    expect(takeReports().map((report) => /^error: .*$/m.exec(report))).toEqual([
      null,
      expect.arrayContaining(["error: It was stopped before it started."]),
    ]);
  });
});

describe("offersBackgroundSubagents", () => {
  it("is for a headless run with more than one subagent at a time", () => {
    expect(offersBackgroundSubagents(true)).toBe(true);
    // Its turns end while subagents run: nothing gives it their reports yet
    expect(offersBackgroundSubagents(false)).toBe(false);
    configureMaxSubagents("1");
    expect(offersBackgroundSubagents(true)).toBe(false);
  });
});

describe("StopSubagent", () => {
  it("stops one, and returns what it had written instead of a report", async () => {
    const id = idOf(await call("a", true));
    await call("b", true);
    await haveStarted("a", "b");

    const result = await stopSubagentTool.run({ id });

    expect(result).toContain("PARTIAL a");
    expect(result).toContain("status: interrupted");
    expect(runningSubagents().map(({ task }) => task)).toEqual(["b"]);
    expect(takeReports()).toEqual([]);
  });

  it("returns the whole report of one that has ended", async () => {
    const id = idOf(await call("a", true));
    await haveStarted("a");
    end.a();
    await reportCame();

    expect(await stopSubagentTool.run({ id })).toContain("ANSWER a");
    expect(takeReports()).toEqual([]);
  });

  it("says which ones run when it doesn't know the id", async () => {
    const id = idOf(await call("a", true));

    await expect(stopSubagentTool.run({ id: "a" })).rejects.toThrow(
      `Running: ${id}`,
    );
  });
});

describe("waitForSubagents", () => {
  beforeEach(async () => {
    await call("a", true);
    await call("b", true);
    await haveStarted("a", "b");
  });

  const settled = async (promise: Promise<void>) => {
    let done = false;
    void promise.then(() => (done = true));
    // Past a timer that was set earlier and is due at once, and what it settles
    await new Promise((resolve) => setTimeout(resolve, 1));
    await new Promise((resolve) => setImmediate(resolve));
    return done;
  };

  it("waits for all of them", async () => {
    const waiting = waitForSubagents(turn.signal);
    end.b();
    await vi.waitFor(() => expect(runningSubagents()).toHaveLength(1));
    expect(await settled(waiting)).toBe(false);

    end.a();
    await waiting;
    // In the order they started
    expect(takeReports().map((r) => /ANSWER ./.exec(r)![0])).toEqual([
      "ANSWER a",
      "ANSWER b",
    ]);
  });

  it("stops them when the run is interrupted, before the wait or during it", async () => {
    const waiting = waitForSubagents(turn.signal);
    turn.abort();
    await waiting;
    expect(takeReports()).toHaveLength(2);

    await call("c", true);
    await waitForSubagents(turn.signal);
    expect(takeReports()).toHaveLength(1);
  });

  it("stops the ones that still run when the time is up", async () => {
    end.a();
    await waitForSubagents(turn.signal, Date.now());

    expect(takeReports().map((r) => /^status: .*$/m.exec(r)![0])).toEqual([
      "status: completed",
      "status: interrupted",
    ]);
  });

  it("waits on when the time left is more than a timer takes", async () => {
    const waiting = waitForSubagents(turn.signal, Date.now() + 2 ** 40);
    expect(await settled(waiting)).toBe(false);

    end.a();
    end.b();
    await waiting;
  });
});
