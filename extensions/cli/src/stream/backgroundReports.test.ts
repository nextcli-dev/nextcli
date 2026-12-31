import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  hasBackgroundSubagents,
  startInBackground,
  stopSubagents,
  takeReports,
} from "../subagent/background.js";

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

const contents = (history: ChatHistoryItem[]) =>
  history.map((item) => item.message.content);

/** A background subagent that reports when it is told to, or stopped */
function start() {
  const { promise, resolve } = Promise.withResolvers<string>();
  startInBackground({ name: "reader", task: "Read" }, (_, controller) => {
    controller.signal.addEventListener("abort", () => resolve("PARTIAL"));
    return promise;
  });
  return { report: () => resolve("REPORT") };
}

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
    const { report } = start();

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
    const { report } = start();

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
    start();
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
    const { report } = start();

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
    const { report } = start();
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
    start();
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
    start();
    const next = continueRun(runOf(new AgentLoopBudget()), ended, false);

    await vi.advanceTimersByTimeAsync(89_999);
    expect(takeReports()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect((await next).continue).toBe(true);
    expect(takeReports()).toEqual(["PARTIAL"]);
  });

  it("stops them when it ends early, and keeps what they had written", async () => {
    const history: ChatHistoryItem[] = [];
    start();

    await endRun(history, runOf(new AgentLoopBudget()));

    expect(contents(history)).toEqual(["PARTIAL"]);
  });
});

describe("a subagent's run", () => {
  it("leaves the main session's background subagents alone", async () => {
    const run = runOf(new AgentLoopBudget(), true);
    const { report } = start();

    expect((await continueRun(run, ended, false)).continue).toBe(false);
    await endRun([], run);
    report();
    await vi.waitFor(() => expect(hasBackgroundSubagents()).toBe(true));
    expect(await historyForCall([], run)).toEqual([]);
    await vi.waitFor(() => expect(takeReports()).toEqual(["REPORT"]));
  });
});
