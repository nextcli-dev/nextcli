import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AgentLoopBudget,
  configureAgentLoopLimits,
  resetAgentLoopLimits,
} from "../stream/agentLoopLimits.js";
import type { ChildRun } from "../stream/runHistory.js";
import type { StreamCallbacks } from "../stream/streamChatResponse.types.js";
import type { ToolRunContext } from "../tools/types.js";
import { abortAll, resetAbortRegistryForTests } from "../util/abortRegistry.js";
import { backgroundSignalManager } from "../util/backgroundSignalManager.js";

import {
  backgroundSubagents,
  BackgroundSubagentState,
  dropSubagents,
  hasBackgroundSubagents,
  keepSubagentsAcrossRuns,
  resetSubagentLifetime,
  runningSubagents,
  runToWake,
  stopSubagents,
  stopSubagentsForUser,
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
async function call(
  task: string,
  background?: boolean,
  offered = true,
  more: Partial<ToolRunContext> = {},
) {
  const tool = (await subagentTool(offered))!;
  return tool.run(
    { description: task, prompt: task, subagent_name: "reader", background },
    { ...context(task), ...more },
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
    (args[5] as { child: ChildRun }).child.answer = `ANSWER ${task}`;
    return controller.signal.aborted ? `PARTIAL ${task}` : `ANSWER ${task}`;
  });
});

afterEach(async () => {
  await stopSubagents();
  takeReports();
  resetSubagentLifetime();
  configureMaxSubagents();
  resetAgentLoopLimits();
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

describe("Ctrl+B", () => {
  it("moves the subagents the turn waits for, as if they had started there", async () => {
    const first = call("a");
    const second = call("b");
    await haveStarted("a", "b");
    expect(showOutput).toHaveBeenCalledTimes(2);

    backgroundSignalManager.signalBackground();
    const id = idOf(await first);
    expect(await second).toContain("Running in the background as ");
    expect(runningSubagents().map(({ task }) => task)).toEqual(["a", "b"]);
    // What it had shown under its call goes on in the panel
    expect(backgroundSubagents()[0]).toMatchObject({
      id,
      toolCallId: "a",
      progress: "Working on a",
      state: BackgroundSubagentState.Running,
    });

    // The turn no longer stops them, and their calls have their results
    turn.abort();
    end.a();
    await vi.waitFor(() => expect(runningSubagents()).toHaveLength(1));
    expect(takeReports()[0]).toContain(
      `ANSWER a\n</subagent_result>\n<task_metadata>\nstatus: completed\nid: ${id}\n`,
    );
    expect(showOutput).toHaveBeenCalledTimes(2);
  });

  it("changes how its asks are shown: the turn no longer waits for it", async () => {
    const onPermissionRequest = vi.fn();
    const result = call("a", undefined, true, { onPermissionRequest });
    await haveStarted("a");
    const child = childStream.mock.calls[0][4] as StreamCallbacks;
    const lastAsk = () => {
      child.onToolPermissionRequest!("Bash", {}, "request_1");
      return onPermissionRequest.mock.lastCall![4];
    };
    const ask = { name: "reader", toolCallId: "a", task: "a" };

    expect(lastAsk()).toEqual({ ...ask, background: false });
    backgroundSignalManager.signalBackground();
    await result;

    expect(lastAsk()).toEqual({ ...ask, background: true });
  });

  it("leaves a call that has ended, and one the run can't leave, as they are", async () => {
    const ended = call("a");
    await haveStarted("a");
    end.a();
    expect(await ended).toContain("ANSWER a");
    const waitedFor = call("b", undefined, false);
    await haveStarted("a", "b");

    backgroundSignalManager.signalBackground();

    expect(runningSubagents()).toEqual([]);
    end.b();
    expect(await waitedFor).toContain("ANSWER b");
  });
});

describe("runToWake", () => {
  it("is for a report that came, unless the user stopped the subagent", async () => {
    await call("a", true);
    await call("b", true);
    await haveStarted("a", "b");
    expect(runToWake()).toBeUndefined();

    stopSubagentsForUser(backgroundSubagents()[0].id);
    await vi.waitFor(() => expect(runningSubagents()).toHaveLength(1));
    expect(runToWake()).toBeUndefined();
    expect(backgroundSubagents()[0].state).toBe(
      BackgroundSubagentState.Stopped,
    );

    end.b();
    await reportCame();
    expect(runToWake()).toBeDefined();
    // The main agent learns of the stopped one too
    expect(takeReports()[0]).toContain("status: interrupted");
  });

  it("passes over a run that is past a limit, whose report stays", async () => {
    configureAgentLoopLimits({ maxTurns: "1" });
    const usedUp = new AgentLoopBudget();
    usedUp.nextTurn();
    const withCallsLeft = new AgentLoopBudget();
    await call("a", true, true, { budget: usedUp });
    await call("b", true, true, { budget: withCallsLeft });
    await haveStarted("a", "b");

    end.a();
    await vi.waitFor(() => expect(runningSubagents()).toHaveLength(1));
    expect(runToWake()).toBeUndefined();

    end.b();
    await reportCame();
    expect(runToWake()?.budget).toBe(withCallsLeft);
    expect(takeReports()[0]).toContain("ANSWER a");
  });
});

describe("dropSubagents", () => {
  it("stops the ones of some calls, whose reports never come", async () => {
    await call("a", true);
    await call("b", true);
    await haveStarted("a", "b");

    dropSubagents(new Set(["a"]));
    await subagentsSaved();

    expect(backgroundSubagents().map(({ task }) => task)).toEqual(["b"]);
    expect(writeSubagentTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "a", status: "interrupted" }),
    );
    dropSubagents();
    expect(hasBackgroundSubagents()).toBe(false);
  });
});

describe("offersBackgroundSubagents", () => {
  it("is for cn -p and the terminal UI, with more than one subagent at a time", () => {
    expect(offersBackgroundSubagents(true)).toBe(true);
    // cn serve: nothing reads a report that comes between its turns yet
    expect(offersBackgroundSubagents(false)).toBe(false);

    keepSubagentsAcrossRuns();
    expect(offersBackgroundSubagents(false)).toBe(true);
    configureMaxSubagents("1");
    expect(offersBackgroundSubagents(true)).toBe(false);
    expect(offersBackgroundSubagents(false)).toBe(false);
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

  it("ends when the run is interrupted, and leaves them running", async () => {
    const waiting = waitForSubagents(turn.signal);
    turn.abort();
    await waiting;
    // Interrupted before the wait
    await waitForSubagents(turn.signal);

    expect(runningSubagents()).toHaveLength(2);
  });

  it("ends when the time is up", async () => {
    await waitForSubagents(turn.signal, Date.now());

    expect(runningSubagents()).toHaveLength(2);
  });

  it("waits on when the time left is more than a timer takes", async () => {
    const waiting = waitForSubagents(turn.signal, Date.now() + 2 ** 40);
    expect(await settled(waiting)).toBe(false);

    end.a();
    end.b();
    await waiting;
  });
});
