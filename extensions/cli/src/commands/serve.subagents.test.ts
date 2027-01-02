import { mkdtempSync, rmSync } from "fs";
import * as net from "net";
import { tmpdir } from "os";
import { join } from "path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as compaction from "../compaction.js";
import { toolPermissionManager } from "../permissions/permissionManager.js";
import { services } from "../services/index.js";
import { AgentLoopBudget } from "../stream/agentLoopLimits.js";
import type { streamChatResponse } from "../stream/streamChatResponse.js";
import {
  dropSubagents,
  resetSubagentLifetime,
  runningSubagents,
} from "../subagent/background.js";
import { trackSubagentRun } from "../subagent/unsaved.js";
import { startTestSubagent } from "../test-helpers/backgroundSubagent.js";
import { currentTraceChain, withTraceChain } from "../trace/trace.js";
import { gracefulExit, updateAgentMetadata } from "../util/exit.js";

import { serve } from "./serve.js";

type Turn = Parameters<typeof streamChatResponse>;

// The real server, registry, history and permission manager. The turns are
// scripted, and the subagents are started by the test.
const { turn } = vi.hoisted(() => ({ turn: vi.fn() }));
vi.mock("../stream/streamChatResponse.js", async () => {
  const trace = await import("../trace/trace.js");
  // As the real loop: one that starts inside another has its own trace chain
  return { streamChatResponse: trace.withTraceChain(turn, () => false) };
});
vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  const state = {
    config: { name: "test" },
    llmApi: {},
    model: { provider: "openai", model: "gpt-4" },
  };
  return {
    ...actual,
    initializeServices: vi.fn(),
    getService: vi.fn(async () => state),
  };
});
vi.mock("../util/exit.js", () => ({
  gracefulExit: vi.fn(async () => {}),
  updateAgentMetadata: vi.fn(async () => {}),
}));

// Room for slow CI runners
const until = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: 10_000 });

/** What each turn answered: the texts of the messages since the last answer */
let asked: string[][];
/** The run each turn goes on with */
let continued: (AgentLoopBudget | undefined)[];
/** The trace chain each turn belongs to */
let chains: unknown[];
/** Turns that wait, by what their messages hold */
let held: Map<string, Promise<void>>;
let base: string;
/** The server's check for inactivity, which an interval calls */
let checkInactivity: () => void;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const post = async (route: string, body: object = {}) => {
  const response = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};
const getState = async () => (await fetch(`${base}/state`)).json();
const send = (message: string) => post("/message", { message });
const hold = (text: string) => {
  const gate = Promise.withResolvers<void>();
  held.set(text, gate.promise);
  return gate.resolve;
};

function askForApproval(background?: ReturnType<typeof startTestSubagent>) {
  const [, , , controller, callbacks] = turn.mock.lastCall as Turn;
  const { signal } = background?.controller ?? controller;
  const args = { command: "npm test" };
  const answer = toolPermissionManager.requestPermission(
    { name: "Bash", arguments: args },
    signal,
  );
  const requestId = toolPermissionManager.getPendingRequestIds().at(-1)!;
  callbacks!.onToolPermissionRequest!(
    "Bash",
    args,
    requestId,
    undefined,
    background
      ? { name: "reader", toolCallId: "call_2", background: true }
      : undefined,
  );
  return { requestId, answer, signal };
}

/** This many turns ran, and the main agent is idle */
const answered = (count: number) =>
  until(async () => {
    expect(asked).toHaveLength(count);
    expect((await getState()).isProcessing).toBe(false);
  });

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const setInterval = vi.spyOn(globalThis, "setInterval");
  const port = await freePort();
  base = `http://localhost:${port}`;
  await serve(undefined, { port: String(port), timeout: "60" });
  checkInactivity = setInterval.mock.calls.find(
    ([, delay]) => delay === 1000,
  )![0] as () => void;
  setInterval.mockRestore();
  await until(async () => expect(await getState()).toBeDefined());
});

beforeEach(() => {
  asked = [];
  continued = [];
  chains = [];
  held = new Map();
  services.chatHistory.setHistory([]);
  vi.mocked(updateAgentMetadata).mockClear();
  turn.mockImplementation(async (...args: Turn) => {
    const history = services.chatHistory.getHistory();
    const last = history.findLastIndex(
      ({ message }) => message.role === "assistant",
    );
    const texts = history
      .slice(last + 1)
      .filter(({ message }) => message.role === "user")
      .map(({ message }) => String(message.content));
    asked.push(texts);
    continued.push(args[5]?.continues);
    chains.push(currentTraceChain());
    await [...held].find(([text]) => texts.join().includes(text))?.[1];
    services.chatHistory.addAssistantMessage(`Answer ${asked.length}`);
    return "";
  });
});

afterEach(() => {
  dropSubagents();
  vi.unstubAllEnvs();
});

afterAll(() => {
  resetSubagentLifetime();
  vi.restoreAllMocks();
});

describe("a background subagent in cn serve", () => {
  it("is in the state, and its report starts a turn under its run's limits", async () => {
    await send("Go");
    await answered(1);
    const budget = new AgentLoopBudget();
    const subagent = startTestSubagent({
      name: "tester",
      task: "Run tests",
      budget,
    });
    subagent.show("● Bash(npm test)");

    expect((await getState()).subagents).toEqual([
      {
        id: subagent.id,
        name: "tester",
        task: "Run tests",
        state: "running",
        toolCallId: "call_1",
        startedAt: expect.any(Number),
        progress: "● Bash(npm test)",
        cost: 0,
      },
    ]);

    subagent.report("ALL-PASS");
    await answered(2);

    expect(asked[1]).toEqual([expect.stringContaining("ALL-PASS")]);
    expect(continued).toEqual([undefined, budget]);
    expect((await getState()).subagents).toEqual([]);
  });

  it("starts a turn whose calls continue the main session's trace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cn-serve-trace-"));
    vi.stubEnv("NEXTCLI_TRACE", "basic");
    vi.stubEnv("NEXTCLI_TRACE_DIR", dir);
    await send("Go");
    await answered(1);

    // Started inside a run, as the Subagent tool does
    const inRun = withTraceChain(
      async () => startTestSubagent(),
      () => false,
    );
    (await inRun()).report();
    await answered(2);

    expect(chains[1]).toBe(chains[0]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts a turn for a report that came during one, once it ends", async () => {
    const release = hold("Go");
    await send("Go");
    await until(() => expect(asked).toHaveLength(1));
    startTestSubagent().report("LATE");
    await until(() => expect(runningSubagents()).toEqual([]));
    expect(asked).toHaveLength(1);

    release();
    await answered(2);

    expect(asked[1]).toEqual([expect.stringContaining("LATE")]);
  });

  it("reports with the next message when one is queued", async () => {
    const release = hold("Go");
    await send("Go");
    await until(() => expect(asked).toHaveLength(1));
    startTestSubagent().report("LATE");
    await send("Queued");

    release();
    await answered(2);

    expect(asked[1]).toEqual([expect.stringContaining("LATE"), "Queued"]);
  });

  it("rejects a background call with stopStream without pausing the main turn or withdrawing its ask", async () => {
    const release = hold("Go");
    await send("Go");
    await until(() => expect(asked).toHaveLength(1));
    const subagent = startTestSubagent({ toolCallId: "call_2" });
    const main = askForApproval();
    const background = askForApproval(subagent);
    try {
      expect(await getState()).toMatchObject({
        pendingPermissions: [
          { requestId: main.requestId },
          { requestId: background.requestId, subagent: { background: true } },
        ],
      });
      expect(
        await post("/permission", {
          requestId: background.requestId,
          approved: false,
          stopStream: true,
        }),
      ).toEqual({ status: 200, body: { success: true, approved: false } });
      expect(await background.answer).toEqual({ approved: false });
      expect(main.signal.aborted).toBe(false);
      expect(await getState()).toMatchObject({
        isProcessing: true,
        pendingPermissions: [{ requestId: main.requestId }],
      });
      await post("/permission", { requestId: main.requestId, approved: true });
      expect(await main.answer).toMatchObject({ approved: true });
    } finally {
      release();
    }
    await answered(1);
  });

  it("goes on after /pause, with its request for approval, and reports with the next message", async () => {
    const release = hold("Go");
    await send("Go");
    await until(() => expect(asked).toHaveLength(1));
    const subagent = startTestSubagent({ toolCallId: "call_2" });
    const { answer } = askForApproval(subagent);

    expect(await post("/pause")).toMatchObject({ body: { success: true } });
    release();
    const state = await getState();
    expect(subagent.controller.signal.aborted).toBe(false);
    expect(state.subagents).toMatchObject([{ state: "running" }]);
    expect(state.pendingPermissions).toMatchObject([
      { subagent: { toolCallId: "call_2", background: true } },
    ]);
    await post("/permission", {
      requestId: state.pendingPermission.requestId,
      approved: true,
    });
    expect(await answer).toMatchObject({ approved: true });

    subagent.report("DONE");
    await until(async () =>
      expect(await getState()).toMatchObject({
        isProcessing: false,
        subagents: [{ state: "reported" }],
      }),
    );
    expect(asked).toHaveLength(1);

    await send("Go on");
    await answered(2);
    expect(asked[1]).toEqual([expect.stringContaining("DONE"), "Go on"]);
  });

  it("keeps its report held after /pause when a ! command runs", async () => {
    const release = hold("Go");
    await send("Go");
    await until(() => expect(asked).toHaveLength(1));
    const subagent = startTestSubagent();
    await post("/pause");
    release();
    subagent.report("HELD");
    await until(async () =>
      expect(await getState()).toMatchObject({
        isProcessing: false,
        subagents: [{ state: "reported" }],
      }),
    );

    await post("/message", { message: "!echo hi", shell: true });
    const state = await until(async () => {
      const current = await getState();
      expect(current.session.history.at(-1).toolCallStates).toMatchObject([
        { status: "done" },
      ]);
      return current;
    });
    expect(state.subagents).toMatchObject([{ state: "reported" }]);
    expect(asked).toHaveLength(1);

    await send("Go on");
    await answered(2);
    expect(asked[1]).toEqual([expect.stringContaining("HELD"), "Go on"]);
  });

  it("is stopped by /subagents/:id/stop, which starts no turn", async () => {
    await send("Go");
    await answered(1);
    const { id, controller } = startTestSubagent();
    startTestSubagent({ toolCallId: "call_2" });

    expect(await post("/subagents/subagent_0/stop")).toEqual({
      status: 404,
      body: { error: "No running subagent subagent_0" },
    });
    expect(await post(`/subagents/${id}/stop`)).toEqual({
      status: 200,
      body: { success: true },
    });

    expect(controller.signal.aborted).toBe(true);
    await until(() => expect(runningSubagents()).toHaveLength(1));
    expect((await getState()).subagents).toMatchObject([
      { id, state: "stopped" },
      { state: "running" },
    ]);
    // It ended already
    expect(await post(`/subagents/${id}/stop`)).toMatchObject({ status: 404 });
    expect(asked).toHaveLength(1);

    await send("Go on");
    await answered(2);
    expect(asked[1][0]).toContain("status: interrupted");
  });

  it("keeps the agent from being complete, and from being marked unread", async () => {
    const markUnread = vi.spyOn(services.storageSync, "markAgentStatusUnread");
    const release = hold("Go");
    await send("Go");
    await until(() => expect(asked).toHaveLength(1));
    const subagent = startTestSubagent();
    release();
    await answered(1);

    expect(updateAgentMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({ isComplete: false }),
    );
    expect(markUnread).not.toHaveBeenCalled();

    subagent.report();
    await answered(2);
    expect(updateAgentMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({ isComplete: true }),
    );
    await until(() => expect(markUnread).toHaveBeenCalledOnce());
  });
});

it("runs a message sent after /pause once the paused turn has ended", async () => {
  const release = hold("Go");
  await send("Go");
  await until(() => expect(asked).toHaveLength(1));

  await post("/pause");
  await send("Next");
  // The state's request is answered after the message's turn could start
  expect((await getState()).messageQueueLength).toBe(1);
  expect(asked).toHaveLength(1);

  release();
  await answered(2);
  expect(asked[1]).toEqual(["Next"]);
});

it("cancels a running /compact with /pause", async () => {
  const compact = vi.spyOn(compaction, "compactChatHistory").mockImplementation(
    (_history, _model, _api, options) =>
      new Promise((_resolve, reject) => {
        const { signal } = options!.abortController!;
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
  const command = post("/command", { command: "compact" });
  await until(async () =>
    expect(await getState()).toMatchObject({
      isProcessing: false,
      isCompacting: true,
    }),
  );

  expect(await post("/pause")).toMatchObject({ body: { success: true } });

  expect(await command).toEqual({
    status: 200,
    body: { message: "Compaction cancelled." },
  });
  expect((await getState()).isCompacting).toBe(false);
  compact.mockRestore();
});

it("doesn't shut down for inactivity while a subagent runs, or right after", async () => {
  await getState();
  startTestSubagent();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);

  checkInactivity();
  dropSubagents();
  checkInactivity();
  expect(console.log).not.toHaveBeenCalledWith(
    expect.stringContaining("Shutting down due to"),
  );
  now.mockRestore();
  // As the server sees it, that was an hour ahead: back to now
  await getState();
});

// The last one: the server is gone after it
it("stops the subagents on exit, and posts the usage once they are saved", async () => {
  const subagent = startTestSubagent();
  const saved = Promise.withResolvers<void>();
  void trackSubagentRun(saved.promise);

  await post("/exit");
  expect(subagent.controller.signal.aborted).toBe(true);
  await until(() => expect(getState()).rejects.toThrow());
  expect(updateAgentMetadata).not.toHaveBeenCalled();

  saved.resolve();
  await until(() => expect(gracefulExit).toHaveBeenCalled());
  expect(updateAgentMetadata).toHaveBeenCalledOnce();
  expect(asked).toEqual([]);
});
