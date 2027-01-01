import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AgentLoopBudget,
  checkAgentLoopLimits,
  configureAgentLoopLimits,
  getAgentLoopLimits,
  getLimitReached,
  isWrapUpMessage,
  resetAgentLoopLimits,
  type SubagentRun,
  wrapUpMessage,
} from "./agentLoopLimits.js";
import {
  estimateFinalCallCost,
  FINAL_ANSWER_TOKENS,
  FINAL_PROMPT_GROWTH,
  finalAnswerMaxTokens,
  recordStreamTelemetry,
} from "./streamChatResponse.helpers.js";
import type { CallUsage } from "./usageLedger.js";

vi.mock("../session.js", () => ({ trackSessionUsage: vi.fn() }));

// oneprovider charges $1.32 per million input tokens and $3.96 per million
// output tokens for deepseek-v4-pro. A reasoning model: it spends output
// tokens thinking before it writes any answer.
const deepseek = {
  provider: "openai",
  model: "deepseek-v4-pro",
  apiBase: "https://api.oneprovider.dev/v1",
  defaultCompletionOptions: { maxTokens: 64_000 },
};

const dollars = (cost: number): CallUsage => ({ tokens: 0, cost });
const tokens = (count: number): CallUsage => ({ tokens: count, cost: 0 });

/** One call of `budget`'s own that used this much */
const call = (budget: AgentLoopBudget, usage: CallUsage) =>
  budget.measure(async (record) => record(usage));

/** Spends from the run's limits without a call of its own: a summary */
const spend = (run: AgentLoopBudget, cost: number) =>
  call(
    new AgentLoopBudget(undefined, false, undefined, { compacts: run }),
    dollars(cost),
  );

/** A call that is still open, until `end` */
function openCall(budget: AgentLoopBudget, usage: CallUsage) {
  const gate = Promise.withResolvers<void>();
  const settled = budget.measure(async (record) => {
    await gate.promise;
    record(usage);
  });
  return {
    end: () => {
      gate.resolve();
      return settled;
    },
  };
}

describe("the --max-cost reserve", () => {
  beforeEach(() => {
    resetAgentLoopLimits();
    configureAgentLoopLimits({ maxCost: "0.30" } as any);
  });

  it("asks for the final answer while it can still be paid for", () => {
    // The numbers of a real review that came back with no answer: the last
    // call cost $0.05 and the history was 45k tokens. The call after it adds
    // tool results, so the final prompt is bigger than the history now.
    const lastCall = { tokens: 40_000, cost: 0.05 };
    const finalCall = () => estimateFinalCallCost(deepseek, 45_000);

    // $0.15 left. One more call like the last one leaves $0.10, but by then
    // the final prompt costs about $0.07 and a full-size answer on top of it
    // another $0.06. The old reserve (the final call alone, about $0.14) let
    // that call go ahead.
    const wrapUp = checkAgentLoopLimits(
      { maxTurns: 100, maxIdenticalToolCalls: 2, maxCostUsd: 0.3 },
      12,
      dollars(0.15),
      lastCall,
      finalCall,
    );

    expect(wrapUp).toMatchObject({ limit: "cost" });
    expect(wrapUp?.stop).toBeUndefined();
  });

  it("leaves the final call enough money for a full answer", () => {
    // A call is made just above the reserve. After it, what is left has to
    // pay for the final prompt (which that call grew) and a full-size answer.
    // A reasoning model that is squeezed into a few thousand tokens spends
    // them all thinking and returns nothing.
    const grownPrompt = Math.ceil(45_000 * FINAL_PROMPT_GROWTH);
    const finalCall = estimateFinalCallCost(deepseek, 45_000);

    expect(finalAnswerMaxTokens(deepseek, finalCall + 1e-6, grownPrompt)).toBe(
      FINAL_ANSWER_TOKENS,
    );
  });

  it("lets a cheap run continue", () => {
    const lastCall = { tokens: 2000, cost: 0.003 };
    expect(
      checkAgentLoopLimits(
        { maxTurns: 100, maxIdenticalToolCalls: 2, maxCostUsd: 0.3 },
        3,
        dollars(0.02),
        lastCall,
        () => estimateFinalCallCost(deepseek, 5_000),
      ),
    ).toBeUndefined();
  });

  it("stops without another call once the limit is passed", () => {
    expect(
      checkAgentLoopLimits(
        { maxTurns: 100, maxIdenticalToolCalls: 2, maxCostUsd: 0.3 },
        20,
        dollars(0.31),
        { tokens: 1000, cost: 0.01 },
        () => 0.01,
      ),
    ).toMatchObject({ limit: "cost", stop: true });
  });
});

// A subagent's calls count against the run that started it, and the run's
// next call is always left for the main session's answer
describe("a subagent's budget", () => {
  beforeEach(() => {
    resetAgentLoopLimits();
  });

  it("counts its calls with the run's and stops one call early", () => {
    configureAgentLoopLimits({ maxTurns: "5" });
    const run = new AgentLoopBudget();
    expect(run.nextTurn()).toBeUndefined(); // call 1 starts the subagent

    const subagent: SubagentRun = { parentBudget: run };
    const child = new AgentLoopBudget(undefined, true, subagent);
    expect(child.nextTurn()).toBeUndefined(); // call 2
    expect(child.nextTurn()).toBeUndefined(); // call 3
    // Call 4 is the child's last: call 5 is the run's answer
    const last = child.nextTurn();
    expect(last).toMatchObject({ limit: "turns" });
    expect(last?.stop).toBeUndefined();
    expect(subagent.limitReached).toBe("turns");
    expect(getLimitReached()).toBeUndefined();

    expect(run.nextTurn()).toEqual({
      limit: "turns",
      description: expect.any(String),
    });
    expect(getLimitReached()).toBe("turns");
  });

  it("makes no call when the run has none left beside its answer", () => {
    configureAgentLoopLimits({ maxTurns: "5" });
    const run = new AgentLoopBudget();
    for (let call = 1; call <= 4; call++) {
      expect(run.nextTurn()).toBeUndefined();
    }

    const child = new AgentLoopBudget(undefined, true, { parentBudget: run });
    expect(child.nextTurn()).toMatchObject({ limit: "turns", stop: true });

    // The refused call wasn't counted: call 5 is still the run's answer
    const answer = run.nextTurn();
    expect(answer).toMatchObject({ limit: "turns" });
    expect(answer?.stop).toBeUndefined();
    expect(run.nextTurn()?.stop).toBe(true);
  });

  it("keeps the run's final answer in its --max-cost reserve", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const run = new AgentLoopBudget(() => 0.3);
    const child = new AgentLoopBudget(() => 0.2, true, { parentBudget: run });
    const alone = new AgentLoopBudget(() => 0.2);

    // $0.45 left: enough for the child's own answer, not for both answers
    await spend(run, 0.55);
    await spend(alone, 0.55);

    expect(alone.nextTurn()).toBeUndefined();
    expect(child.nextTurn()).toMatchObject({ limit: "cost" });
    expect(getLimitReached()).toBeUndefined();
  });

  it("caps its own calls at its definition's maxTurns, not the run's", () => {
    configureAgentLoopLimits({ maxTurns: "100" });
    const run = new AgentLoopBudget();
    // The run's own calls before it starts the child don't count for it
    for (let call = 1; call <= 3; call++) {
      expect(run.nextTurn()).toBeUndefined();
    }

    const subagent: SubagentRun = { parentBudget: run, maxTurns: 2 };
    const child = new AgentLoopBudget(undefined, true, subagent);
    expect(child.nextTurn()).toBeUndefined();
    const last = child.nextTurn();
    expect(last).toEqual({
      limit: "turns",
      description: "limit of 2 model calls (maxTurns)",
    });
    expect(isWrapUpMessage(wrapUpMessage(last!))).toBe(true);
    expect(subagent.limitReached).toBe("turns");
    expect(child.nextTurn()).toMatchObject({ limit: "turns", stop: true });
    // The run itself is far from its limit
    expect(getLimitReached()).toBeUndefined();
    expect(run.nextTurn()).toBeUndefined();
  });

  it("counts what the run spent before it, and leaves the run's answer its money", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const run = new AgentLoopBudget(() => 0.3);
    await spend(run, 0.5);
    const child = new AgentLoopBudget(() => 0.1, true, { parentBudget: run });

    expect(child.costLeft()).toBeCloseTo(0.2);
    expect(run.costLeft()).toBeCloseTo(0.5);
  });
});

// Subagents that run at the same time share the run's limits
describe("calls that overlap", () => {
  beforeEach(() => {
    resetAgentLoopLimits();
  });

  const subagents = (run: AgentLoopBudget) =>
    [run, run].map(
      (parentBudget) => new AgentLoopBudget(undefined, true, { parentBudget }),
    );

  it("are each charged their own usage", async () => {
    configureAgentLoopLimits({ maxSessionTokens: "100000" });
    const [small, large] = subagents(new AgentLoopBudget());

    const smallCall = openCall(small, tokens(1_000));
    const largeCall = openCall(large, tokens(40_000));
    await largeCall.end();
    await smallCall.end();

    // 59,000 left: twice the small call fits, twice the large one doesn't
    expect(small.nextTurn()).toBeUndefined();
    small.release();
    expect(large.nextTurn()).toMatchObject({ limit: "tokens" });
  });

  it("can't both spend the last of the run's limit", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const [first, second] = subagents(new AgentLoopBudget());
    await call(first, dollars(0.25));
    await call(second, dollars(0.25));

    // $0.50 left covers one more pair of calls like the last, for one of them
    expect(first.nextTurn()).toBeUndefined();
    expect(second.nextTurn()).toMatchObject({ limit: "cost" });
  });

  it("holds the room only until the call settles, at what it really cost", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const run = new AgentLoopBudget();
    const [first] = subagents(run);
    await call(first, dollars(0.25));

    first.nextTurn();
    expect(run.costLeft()).toBeCloseTo(0.5);
    // Its own open call is in its reserve already
    expect(first.costLeft()).toBeCloseTo(0.75);

    await call(first, dollars(0.05));
    expect(run.costLeft()).toBeCloseTo(0.7);
  });

  describe("near a limit", () => {
    const lastAndNotStopped = (limit: string) => ({
      limit,
      description: expect.any(String),
    });

    it("all get to answer within --max-turns, and so does the run", () => {
      configureAgentLoopLimits({ maxTurns: "7" });
      const run = new AgentLoopBudget();
      run.nextTurn(); // call 1 starts them
      const [first, second] = subagents(run);

      expect(first.nextTurn()).toBeUndefined(); // call 2
      expect(second.nextTurn()).toBeUndefined(); // call 3
      expect(first.nextTurn()).toBeUndefined(); // call 4
      // Call 5: 6 is for the other's answer and 7 for the run's
      expect(second.nextTurn()).toEqual(lastAndNotStopped("turns"));
      expect(first.nextTurn()).toEqual(lastAndNotStopped("turns"));
      expect(run.nextTurn()).toEqual(lastAndNotStopped("turns"));
    });

    it.each([
      ["--max-session-tokens", { maxSessionTokens: "100000" }, "tokens"],
      ["--max-cost", { maxCost: "1" }, "cost"],
    ])("answer while %s covers both answers", async (_, limits, limit) => {
      configureAgentLoopLimits(limits);
      const run = new AgentLoopBudget();
      // 56,000 tokens and $0.70 left after both: enough for another call and
      // an answer, but not with room for the other's answer after them. With
      // only the cost of the other's last call kept, the first would go on.
      const lastCall = { tokens: 22_000, cost: 0.15 };
      const answer = { tokens: 22_000, cost: 0.35 };
      const [first, second] = [run, run].map(
        (parentBudget) =>
          new AgentLoopBudget(() => answer.cost, true, { parentBudget }),
      );
      await call(first, lastCall);
      await call(second, lastCall);

      expect(first.nextTurn()).toEqual(lastAndNotStopped(limit));
      if (limit === "cost") {
        // Its answer can't spend the room kept for the other's
        expect(first.costLeft()).toBeCloseTo(0.35);
      }
      await call(first, answer);
      expect(second.nextTurn()).toEqual(lastAndNotStopped(limit));
      if (limit === "cost") {
        // The other one has answered: what is left is its own
        expect(second.costLeft()).toBeCloseTo(0.35);
      }
    });

    it("let a subagent go on where another's answer needs no room", async () => {
      configureAgentLoopLimits({ maxCost: "1" });
      const run = new AgentLoopBudget();
      const only = new AgentLoopBudget(() => 0.22, true, { parentBudget: run });
      await spend(run, 0.22);
      await call(only, dollars(0.22));

      expect(only.nextTurn()).toBeUndefined();
    });

    it("keep no room for one that has ended", () => {
      configureAgentLoopLimits({ maxTurns: "5" });
      const run = new AgentLoopBudget();
      run.nextTurn();
      const [first, second] = subagents(run);
      expect(first.nextTurn()).toBeUndefined(); // call 2
      first.end();

      expect(second.nextTurn()).toBeUndefined(); // call 3
    });
  });

  // It left them in the background, and works beside them
  it.each([
    ["--max-turns", { maxTurns: "4" }],
    ["--max-session-tokens", { maxSessionTokens: "100000" }],
    ["--max-cost", { maxCost: "1" }],
  ])(
    "put the run at its limit when %s doesn't cover another call and their answers",
    async (_, limits) => {
      configureAgentLoopLimits(limits);
      const lastCall = { tokens: 22_000, cost: 0.15 };
      const run = new AgentLoopBudget(() => 0.35);
      const child = new AgentLoopBudget(() => 0.35, true, {
        parentBudget: run,
      });
      for (const budget of [run, child]) {
        expect(budget.nextTurn()).toBeUndefined();
        await call(budget, lastCall);
      }

      expect(run.atLimit()).toBe(true);
      // Asking makes no call, and doesn't end the run
      expect(getLimitReached()).toBeUndefined();

      child.end();
      expect(run.atLimit()).toBe(false);
      expect(run.nextTurn()).toBeUndefined();
    },
  );

  describe("on their first call, before any usage is known", () => {
    /** Subagents of one run that start with a request of this size */
    const starting = (firstCall: CallUsage) => {
      const parentBudget = new AgentLoopBudget();
      return [parentBudget, parentBudget].map(
        (run) =>
          new AgentLoopBudget(
            undefined,
            true,
            { parentBudget: run },
            { firstCall: () => firstCall },
          ),
      );
    };

    it.each([
      ["--max-cost", { maxCost: "1" }, dollars(0.6), "cost"],
      [
        "--max-session-tokens",
        { maxSessionTokens: "100000" },
        tokens(60_000),
        "tokens",
      ],
    ])(
      "aren't both made when %s covers only one",
      (_, limits, firstCall, limit) => {
        configureAgentLoopLimits(limits);
        const [first, second] = starting(firstCall);

        expect(first.nextTurn()).toBeUndefined();
        // Stopped, not asked for a final answer: that call wouldn't fit either
        expect(second.nextTurn()).toMatchObject({ limit, stop: true });
      },
    );

    it("are both made when the limits cover them and an answer after each", () => {
      configureAgentLoopLimits({ maxCost: "1", maxSessionTokens: "100000" });
      const [first, second] = starting({ tokens: 30_000, cost: 0.3 });

      expect(first.nextTurn()).toBeUndefined();
      expect(second.nextTurn()).toBeUndefined();
    });

    it("don't count for a call that has the run to itself", () => {
      configureAgentLoopLimits({ maxCost: "1" });
      const [only] = starting(dollars(2));

      expect(only.nextTurn()).toBeUndefined();
    });
  });

  it("gives back the room of a call that failed", async () => {
    configureAgentLoopLimits({ maxCost: "1" });
    const run = new AgentLoopBudget();
    const [first] = subagents(run);
    await call(first, dollars(0.25));

    first.nextTurn();
    await expect(
      first.measure(async () => {
        throw new Error("503");
      }),
    ).rejects.toThrow("503");

    expect(run.costLeft()).toBeCloseTo(0.75);
  });
});

describe("a call beside the run's own (a background summary)", () => {
  beforeEach(() => {
    resetAgentLoopLimits();
  });

  it("is allowed while the cost left keeps the next call's reserve with it added", async () => {
    configureAgentLoopLimits({ maxCost: "1.00" } as any);
    const budget = new AgentLoopBudget(() => 0.01);
    budget.nextTurn();
    const summary = { tokens: 50_000, cost: 0.1 };

    expect(budget.allowsBackgroundCall(summary)).toBe(true);
    // $0.15 left: more than the 10% floor, less than twice the call
    await spend(budget, 0.85);
    expect(budget.allowsBackgroundCall(summary)).toBe(false);
  });

  it("counts against the run that pays for it while it is open", async () => {
    configureAgentLoopLimits({ maxCost: "100" });
    const run = new AgentLoopBudget();
    await call(run, dollars(10));
    expect(run.allowsBackgroundCall(dollars(30))).toBe(true);

    // Three times as large as the run's own calls
    const summary = openCall(
      new AgentLoopBudget(undefined, false, undefined, {
        compacts: run,
        firstCall: () => dollars(30),
      }),
      dollars(30),
    );
    // It was let through, so it doesn't stop the run's next calls
    for (let turn = 0; turn < 5; turn++) {
      expect(run.nextTurn()).toBeUndefined();
      await call(run, dollars(10));
    }
    // $60 used and $30 held: one call like the last is left, for the answer
    expect(run.nextTurn()).toMatchObject({ limit: "cost" });
    await call(run, dollars(10));
    await summary.end();

    expect(run.costLeft()).toBe(0);
  });

  it("isn't counted as part of the run's call it overlaps", async () => {
    configureAgentLoopLimits({ maxSessionTokens: "100000" });
    const budget = new AgentLoopBudget();
    const summary = new AgentLoopBudget(undefined, false, undefined, {
      compacts: budget,
    });
    budget.nextTurn();

    // The run's own call used 1,000 tokens; a background summary of 40,000
    // settled while it ran
    await budget.measure(async (record) => {
      await summary.measure(async (recordUsage) =>
        recordStreamTelemetry({
          requestStartTime: 0,
          responseEndTime: 1,
          inputTokens: 0,
          outputTokens: 0,
          model: deepseek,
          fullUsage: { prompt_tokens: 40_000, completion_tokens: 0 },
          skipLastUsage: true,
          recordUsage,
          call: { preparation: "p1" },
        }),
      );
      record(tokens(1_000));
    });

    // 59,000 left: twice the run's own call fits, twice both wouldn't
    expect(budget.nextTurn()).toBeUndefined();
    // The run paid for the summary all the same
    expect(budget.allowsBackgroundCall(tokens(30_000))).toBe(false);
  });

  it("is never made when the run's next call is its last, and counts no turn", () => {
    configureAgentLoopLimits({ maxTurns: "3" });
    const budget = new AgentLoopBudget();
    budget.nextTurn();

    expect(budget.allowsBackgroundCall({ tokens: 1, cost: 0 })).toBe(true);
    expect(budget.allowsBackgroundCall({ tokens: 1, cost: 0 })).toBe(true);
    // Turn 2 of 3: the call after it is the last
    budget.nextTurn();
    expect(budget.allowsBackgroundCall({ tokens: 1, cost: 0 })).toBe(false);
  });
});

describe("--max-time", () => {
  // When the limits were set, in milliseconds since the epoch
  let setAt: number;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    resetAgentLoopLimits();
    setAt = Date.now();
    configureAgentLoopLimits({ maxTime: "1000" });
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAgentLoopLimits();
  });

  /** The time this many seconds after the limits were set */
  const after = (seconds: number) => setAt + seconds * 1000;

  /**
   * What the next turn of a run gets, when the run starts `start` seconds
   * after the limits were set and its turns take these many seconds
   */
  function nextTurnAfter(start: number, ...turnSeconds: number[]) {
    let elapsed = start;
    vi.setSystemTime(after(elapsed));
    const budget = new AgentLoopBudget();
    let wrapUp = budget.nextTurn();
    for (const seconds of turnSeconds) {
      elapsed += seconds;
      vi.setSystemTime(after(elapsed));
      wrapUp = budget.nextTurn();
    }
    return wrapUp;
  }

  it("counts from when the limits are set", () => {
    expect(getAgentLoopLimits()).toMatchObject({
      maxSeconds: 1000,
      deadline: after(1000),
    });
  });

  it("goes on while the time left covers a turn like the last and the answer", () => {
    // 300 left: a 150-second turn and the 100 seconds kept for the answer
    expect(nextTurnAfter(550, 150)).toBeUndefined();
  });

  it("wraps up when it doesn't", () => {
    // 300 left: less than a 250-second turn and the 100 kept
    expect(nextTurnAfter(450, 250)).toEqual({
      limit: "time",
      description: "time limit of 1000 seconds (--max-time)",
    });
    expect(getLimitReached()).toBe("time");
  });

  it("keeps only the tenth for the answer before the first turn", () => {
    expect(nextTurnAfter(899)).toBeUndefined();
    expect(nextTurnAfter(901)).toMatchObject({ limit: "time" });
  });

  it("still makes the final call past the deadline", () => {
    const wrapUp = nextTurnAfter(1190, 10);
    expect(wrapUp).toMatchObject({ limit: "time" });
    expect(wrapUp).not.toHaveProperty("stop");
  });

  it("is off without the flag", () => {
    resetAgentLoopLimits();
    configureAgentLoopLimits({});
    expect(nextTurnAfter(1e6, 500)).toBeUndefined();
  });

  it("rejects a time that isn't a positive number", () => {
    expect(() => configureAgentLoopLimits({ maxTime: "soon" })).toThrow(
      /--max-time/,
    );
  });

  it("times each turn of a run from one call to the next", () => {
    // 200 left after two 400-second turns: less than 400 plus the 100 kept
    expect(nextTurnAfter(0, 400)).toBeUndefined();
    expect(nextTurnAfter(0, 400, 400)).toMatchObject({ limit: "time" });
  });

  it("doesn't time a compaction's call", () => {
    vi.setSystemTime(after(950));
    expect(new AgentLoopBudget(undefined, false).nextTurn()).toBeUndefined();
  });
});

describe("isWrapUpMessage", () => {
  // What the --max-turns check asks for once the run is past its limit
  const turnsWrapUp = () =>
    wrapUpMessage(
      checkAgentLoopLimits(
        { maxTurns: 5, maxIdenticalToolCalls: 2 },
        6,
        dollars(0),
        undefined,
      )!,
    );

  it("recognises the message a limit's wrap-up writes", () => {
    expect(isWrapUpMessage(turnsWrapUp())).toBe(true);
    expect(
      isWrapUpMessage(
        wrapUpMessage({
          limit: "time",
          description: "time limit of 1000 seconds (--max-time)",
        }),
      ),
    ).toBe(true);
  });

  it("recognises nothing else, even a message that quotes it", () => {
    expect(isWrapUpMessage("This run has reached its end, thanks")).toBe(false);
    expect(isWrapUpMessage("Stop working now and do not call any tools.")).toBe(
      false,
    );
    // Its start and its stop sentence, then the user's own words
    expect(
      isWrapUpMessage(
        "This run has reached its limit. Stop working now and do not call any tools. But first, fix the docs.",
      ),
    ).toBe(false);
    expect(isWrapUpMessage(`${turnsWrapUp()} Also fix the docs.`)).toBe(false);
    expect(isWrapUpMessage(`Note: ${turnsWrapUp()}`)).toBe(false);
  });
});
