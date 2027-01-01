import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import {
  isSubagentReports,
  parseSubagentResult,
  splitSubagentReports,
  subagentStarted,
} from "@nextcli/subagent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  hasBackgroundSubagents,
  keepSubagentsAcrossRuns,
  resetSubagentLifetime,
  runningSubagents,
  stopSubagents,
  takeReports,
} from "../subagent/background.js";
import { startTestSubagent } from "../test-helpers/backgroundSubagent.js";

import {
  AgentLoopBudget,
  configureAgentLoopLimits,
  resetAgentLoopLimits,
} from "./agentLoopLimits.js";
import { continueRun, endRun, historyForCall } from "./backgroundReports.js";

// No history service: a run's messages are added to the history it gives
vi.mock("../services/index.js", () => ({
  services: { chatHistory: { isReady: () => false } },
}));

const runOf = (budget: AgentLoopBudget, ownHistory = false) => ({
  budget,
  ownHistory,
  signal: new AbortController().signal,
  askedForAnswer: false,
});

/** The texts in a message with reports, or the message itself */
const contents = (history: ChatHistoryItem[]) =>
  history.flatMap((item) => textsOf(item.message.content as string));
const textsOf = (message: string) =>
  isSubagentReports(message)
    ? splitSubagentReports(message).map(
        (report) => parseSubagentResult(report).text,
      )
    : [message];

/** One call of the budget's own */
const spend = (budget: AgentLoopBudget, cost: number) =>
  budget.measure(async (record) => record({ tokens: 0, cost }));

const ended = { shouldContinue: false, content: "Waiting", chatHistory: [] };

beforeEach(resetAgentLoopLimits);

afterEach(async () => {
  vi.useRealTimers();
  await stopSubagents();
  takeReports();
  resetAgentLoopLimits();
});

describe("the main session's run", () => {
  it("adds a report before the call after it came, without waiting for one", async () => {
    const run = runOf(new AgentLoopBudget());
    const { report } = startTestSubagent();

    expect(await historyForCall([], run)).toEqual([]);
    report();
    await vi.waitFor(async () =>
      expect(contents(await historyForCall([], run))).toEqual(["REPORT"]),
    );
  });

  it("near --max-turns, waits until its subagents have answered", async () => {
    configureAgentLoopLimits({ maxTurns: "3" });
    const budget = new AgentLoopBudget();
    budget.nextTurn(); // call 1 starts the subagent
    const child = new AgentLoopBudget(undefined, true, {
      parentBudget: budget,
    });
    const { report } = startTestSubagent();

    // Call 2 would leave call 3 for the run's answer, and none for the child's
    const waiting = historyForCall([], runOf(budget));
    expect(child.nextTurn()).toMatchObject({ limit: "turns" });
    child.end();
    report();

    expect(contents(await waiting)).toEqual(["REPORT"]);
    expect(budget.nextTurn()).toMatchObject({ limit: "turns" });
  });

  it("past a limit, ends at once and stops them", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const budget = new AgentLoopBudget();
    const run = runOf(budget);
    startTestSubagent();
    await spend(budget, 1.2);

    // No call is left for their reports, after tools or after an answer
    expect(await historyForCall([], run)).toEqual([]);
    expect((await continueRun(run, ended, false)).continue).toBe(true);
    expect(budget.nextTurn()).toMatchObject({ limit: "cost", stop: true });
    const history: ChatHistoryItem[] = [];
    await endRun(history, run);
    expect(contents(history)).toEqual(["PARTIAL"]);
  });

  it("waits when only the room held for their open calls is past the limit", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const budget = new AgentLoopBudget();
    const child = new AgentLoopBudget(
      undefined,
      true,
      { parentBudget: budget },
      { firstCall: () => ({ tokens: 0, cost: 0.4 }) },
    );
    await spend(budget, 0.7);
    child.nextTurn(); // $0.70 used and $0.40 held
    const { report } = startTestSubagent();

    const waiting = historyForCall([], runOf(budget));
    await spend(child, 0.1);
    child.end();
    report();

    expect(contents(await waiting)).toEqual(["REPORT"]);
    const wrapUp = budget.nextTurn();
    expect(wrapUp?.limit).toBe("cost");
    expect(wrapUp?.stop).toBeUndefined();
  });

  it("goes on after an answer once every subagent has reported", async () => {
    const run = runOf(new AgentLoopBudget());
    const { report } = startTestSubagent();
    const next = continueRun(run, ended, false);
    let wentOn = false;
    void next.then(() => (wentOn = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(wentOn).toBe(false);
    report();

    expect(await next).toEqual({ continue: true, chatHistory: [] });
    expect(contents(await historyForCall([], run))).toEqual(["REPORT"]);
    // With none left, the next answer is the final one
    expect((await continueRun(run, ended, false)).continue).toBe(false);
  });

  it("near --max-time, waits, then stops them for the final answer", async () => {
    vi.useFakeTimers();
    configureAgentLoopLimits({ maxTime: "100" });
    const budget = new AgentLoopBudget();
    const run = runOf(budget);
    budget.nextTurn();
    startTestSubagent();
    await vi.advanceTimersByTimeAsync(40_000);
    // Another turn of 40 s fits before the last 10 s
    expect(await historyForCall([], run)).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    const waiting = historyForCall([], run);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(takeReports()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(contents(await waiting)).toEqual(["PARTIAL"]);
    expect(budget.nextTurn()).toMatchObject({ limit: "time" });
  });

  it("stops them when --max-time leaves only the final answer's time", async () => {
    vi.useFakeTimers();
    configureAgentLoopLimits({ maxTime: "100" });
    startTestSubagent();
    const next = continueRun(runOf(new AgentLoopBudget()), ended, false);

    await vi.advanceTimersByTimeAsync(89_999);
    expect(takeReports()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect((await next).continue).toBe(true);
    expect(takeReports().flatMap(textsOf)).toEqual(["PARTIAL"]);
  });

  it("stops them when it ends early, and keeps what they had written", async () => {
    const history: ChatHistoryItem[] = [];
    startTestSubagent();

    await endRun(history, runOf(new AgentLoopBudget()));

    expect(contents(history)).toEqual(["PARTIAL"]);
  });
});

describe("a run that background subagents outlive", () => {
  beforeEach(keepSubagentsAcrossRuns);
  afterEach(resetSubagentLifetime);

  it("ends at its answer and leaves them running", async () => {
    const run = runOf(new AgentLoopBudget());
    const history: ChatHistoryItem[] = [];
    startTestSubagent();

    expect((await continueRun(run, ended, false)).continue).toBe(false);
    await endRun(history, run);

    expect(history).toEqual([]);
    expect(runningSubagents()).toHaveLength(1);
  });

  it("leaves them running when it is interrupted while it waits near a limit", async () => {
    configureAgentLoopLimits({ maxTurns: "1" });
    const controller = new AbortController();
    const run = { ...runOf(new AgentLoopBudget()), signal: controller.signal };
    startTestSubagent();

    const waiting = historyForCall([], run);
    controller.abort();
    await waiting;

    expect(runningSubagents()).toHaveLength(1);
  });
});

describe("a resumed session", () => {
  const started = (id: string): ChatHistoryItem => ({
    message: { role: "assistant", content: "" },
    contextItems: [],
    toolCallStates: [
      {
        toolCallId: "call_0",
        toolCall: {
          id: "call_0",
          type: "function",
          function: { name: "Subagent", arguments: "" },
        },
        status: "done",
        parsedArgs: { subagent_name: "reader", description: "Read the logs" },
        output: [
          {
            name: "",
            description: "",
            content: subagentStarted({ id, name: "", task: "" }),
          },
        ],
      },
    ],
  });

  it("learns which reports never come, and its new subagents get other ids", async () => {
    const run = runOf(new AgentLoopBudget());

    const history = await historyForCall([started("subagent_500")], run);

    expect(history).toHaveLength(2);
    expect(history[1].message.content).toContain(
      "- subagent_500 (reader): Read the logs",
    );
    // Said once
    expect(await historyForCall(history, run)).toHaveLength(2);
    expect(startTestSubagent().id).toBe("subagent_501");
  });

  it("isn't told of one whose report waits for this call", async () => {
    const { id, report } = startTestSubagent();
    report();
    await vi.waitFor(() => expect(runningSubagents()).toEqual([]));

    const history = await historyForCall(
      [started(id)],
      runOf(new AgentLoopBudget()),
    );

    expect(contents(history.slice(1))).toEqual(["REPORT"]);
  });
});

describe("a subagent's run", () => {
  it("leaves the main session's background subagents alone", async () => {
    const run = runOf(new AgentLoopBudget(), true);
    const { report } = startTestSubagent();

    expect((await continueRun(run, ended, false)).continue).toBe(false);
    await endRun([], run);
    report();
    await vi.waitFor(() => expect(hasBackgroundSubagents()).toBe(true));
    expect(await historyForCall([], run)).toEqual([]);
    await vi.waitFor(() =>
      expect(takeReports().flatMap(textsOf)).toEqual(["REPORT"]),
    );
  });
});
