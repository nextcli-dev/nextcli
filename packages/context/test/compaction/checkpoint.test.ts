import { describe, expect, it } from "vitest";

import {
  applyCheckpoint,
  compactionPolicy,
  foldableTokens,
  isPreparedValid,
  planCut,
  prepareCheckpoint,
  tailBudget,
} from "../../src/index.js";

import { checkpoint, count, reply, step, toolResult, user } from "./helpers.js";

const big = (n: number) => "x".repeat(n);

describe("planCut", () => {
  it("keeps the longest tail that fits the budget", () => {
    const items = [
      user(big(100)),
      reply(big(100)),
      user(big(30)),
      reply(big(30)),
      user(big(30)),
    ];
    expect(planCut(items, { tailTokens: 60, count })).toBe(3);
    expect(planCut(items, { tailTokens: 90, count })).toBe(2);
  });

  it("never separates a tool result item from the call before it", () => {
    const items = [
      user("task"),
      reply(big(100)),
      {
        message: {
          role: "assistant",
          content: big(10),
          toolCalls: [{ id: "call" }],
        },
      },
      toolResult(big(50)),
      reply(big(5)),
    ];
    // Only a tail starting at the tool result (55 tokens) fits 60, but that
    // would leave its call in the summary: the next allowed cut is after it
    expect(planCut(items, { tailTokens: 60, count })).toBe(4);
    // With room for the call, the call and its result stay together
    expect(planCut(items, { tailTokens: 65, count })).toBe(2);
  });

  it("keeps a step that is still running in the tail", () => {
    const items = [
      user("task"),
      step("Read", { path: "a" }, big(100)),
      step("Bash", { command: "npm test" }, "", "calling"),
      reply(big(10)),
    ];
    // The settled items end before the running call, so the cut can't pass it
    expect(planCut(items, { tailTokens: 0, count })).toBe(2);
  });

  it("summarizes an earlier checkpoint again, never keeps it in the tail", () => {
    const items = [
      checkpoint(big(50)),
      reply(big(40)),
      user(big(10)),
      reply(big(10)),
    ];
    const cut = planCut(items, { tailTokens: 1_000, count })!;
    expect(cut).toBe(2);
    expect(
      planCut([checkpoint("s"), user("only")], { tailTokens: 1_000, count }),
    ).toBe(undefined);
  });

  it("falls back to the shortest allowed tail when none fits", () => {
    const items = [user("task"), reply(big(10)), user(big(500))];
    expect(planCut(items, { tailTokens: 100, count })).toBe(2);
  });

  it("always keeps the newest item, so a one-message history has nothing to cut", () => {
    expect(planCut([user("task")], { tailTokens: 0, count })).toBe(undefined);
    expect(
      planCut([user("task"), reply(big(900))], { tailTokens: 0, count }),
    ).toBe(1);
    expect(planCut([], { tailTokens: 0, count })).toBe(undefined);
  });

  it("skips the boundaries the host rules out", () => {
    const items = [
      user(big(100)),
      reply(big(100)),
      user(big(30)),
      reply(big(30)),
      user(big(30)),
    ];
    // Without the rule the tail would start at 3 (see the first test)
    expect(
      planCut(items, { tailTokens: 60, count, canCutAt: (i) => i !== 3 }),
    ).toBe(4);
    expect(
      planCut(items, { tailTokens: 60, count, canCutAt: () => false }),
    ).toBe(undefined);
  });

  it("sizes the tail at 20% of the threshold", () => {
    expect(
      tailBudget(compactionPolicy({ window: 64_000, outputReserve: 16_384 })),
    ).toBe(6_523);
  });
});

describe("foldableTokens", () => {
  it("counts what the cut folds, without an earlier checkpoint, which is summarized again", () => {
    const items = [
      checkpoint(big(50)),
      reply(big(40)),
      user(big(10)),
      reply(big(10)),
    ];
    expect(planCut(items, { tailTokens: 1_000, count })).toBe(2);
    expect(foldableTokens(items, 2, count)).toBe(40);
    expect(
      foldableTokens([user(big(30)), reply(big(20)), user("x")], 2, count),
    ).toBe(50);
  });

  it("is nothing when the newest step is all a fold would keep, until a newer step comes", () => {
    const tail = { tailTokens: 6_524, count };
    // A fold kept only the large output the model read last
    const after = [
      checkpoint("s"),
      step("Read", { path: "a.log" }, big(30_000)),
    ];
    expect(foldableTokens(after, planCut(after, tail), count)).toBe(0);
    // The next step makes it foldable
    const next = [...after, step("Read", { path: "b.log" }, big(30_000))];
    expect(foldableTokens(next, planCut(next, tail), count)).toBe(30_000);
  });
});

describe("prepared checkpoints", () => {
  const items = [user("task"), reply("a"), user("more"), reply("b")];

  it("stay valid while the tail grows or its items change", () => {
    const prepared = prepareCheckpoint(items, 2, "p1");
    expect(isPreparedValid(prepared, [...items, user("next")], "p1")).toBe(
      true,
    );
    expect(
      isPreparedValid(prepared, [items[0], items[1], user("edited")], "p1"),
    ).toBe(true);
  });

  it("go stale on a rewind, an edit before the cut, a new session or a prefix change", () => {
    const prepared = prepareCheckpoint(items, 2, "p1");
    expect(isPreparedValid(prepared, items.slice(0, 1), "p1")).toBe(false);
    expect(
      isPreparedValid(
        prepared,
        [items[0], reply("changed"), ...items.slice(2)],
        "p1",
      ),
    ).toBe(false);
    expect(
      isPreparedValid(prepared, [user("other task"), ...items.slice(1)], "p1"),
    ).toBe(false);
    expect(isPreparedValid(prepared, items, "p2")).toBe(false);
  });

  it("go stale when an item inside the summarized range changes", () => {
    const prepared = prepareCheckpoint(items, 3, "p1");
    expect(isPreparedValid(prepared, items, "p1")).toBe(true);
    // Only the middle item differs: the first and the last summarized match
    expect(
      isPreparedValid(
        prepared,
        [items[0], reply("rewritten"), ...items.slice(2)],
        "p1",
      ),
    ).toBe(false);
    expect(
      isPreparedValid(
        prepared,
        [
          items[0],
          { ...items[1], conversationSummary: "s" },
          ...items.slice(2),
        ],
        "p1",
      ),
    ).toBe(false);
  });

  it("commit as the checkpoint followed by the verbatim tail", () => {
    const prepared = prepareCheckpoint(items, 2, "p1");
    const grown = [...items, user("next")];
    const cp = checkpoint("summary");
    expect(applyCheckpoint(grown, prepared, cp)).toEqual([
      cp,
      ...grown.slice(2),
    ]);
    expect(grown).toHaveLength(5);
  });
});
