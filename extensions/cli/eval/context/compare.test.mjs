import { describe, expect, it } from "vitest";

import { compare, judge } from "./compare.mjs";

/** A run as run.mjs records it, with the fields the flip rule reads */
const run = (fields) => ({
  model: "qwen",
  window: 64_000,
  task: 1,
  rep: 1,
  success: true,
  recallCorrect: 5,
  recallTotal: 5,
  recallScore: 1,
  searchOnlyCorrect: 0,
  searchOnlyTotal: 0,
  loop: false,
  costUsd: 1,
  wallMs: 100_000,
  compactionInputTokens: 0,
  compactionCachedTokens: 0,
  preparedCommits: 0,
  preparedReady: 0,
  preparedUnusedCostUsd: 0,
  ...fields,
});

const reps = (fields) => [1, 2, 3].map((rep) => run({ rep, ...fields }));
const verdict = (rows, name) => rows.find((r) => r.name === name).verdict;

describe("the flip rule", () => {
  it("passes a checkpoint run that does as well for no more cost", () => {
    const legacy = reps({});
    const checkpoint = reps({
      searchOnlyCorrect: 2,
      searchOnlyTotal: 2,
      compactionInputTokens: 10_000,
      compactionCachedTokens: 9_000,
      preparedCommits: 2,
      preparedReady: 2,
      costUsd: 1.05,
      wallMs: 110_000,
    });

    const { flip, text } = compare(legacy, checkpoint);

    expect(flip).toBe(true);
    expect(text).toContain("**Flip: yes.**");
  });

  it("judges nothing it has no data for", () => {
    const rows = judge(reps({}), reps({}));

    expect(verdict(rows, "facts the session lost, recalled")).toBe("n/a");
    expect(verdict(rows, "summary calls read from the cache")).toBe("n/a");
    expect(verdict(rows, "prepared commits ready")).toBe("n/a");
  });

  it.each([
    ["recall", { recallCorrect: 4, recallScore: 0.8 }],
    [
      "facts the session lost, recalled",
      { searchOnlyCorrect: 1, searchOnlyTotal: 2 },
    ],
    ["cost", { costUsd: 1.11 }],
    ["median wall time", { wallMs: 116_000 }],
    [
      "summary calls read from the cache",
      { compactionInputTokens: 10_000, compactionCachedTokens: 4_000 },
    ],
    ["prepared commits ready", { preparedCommits: 5, preparedReady: 3 }],
    ["unused preparations", { preparedUnusedCostUsd: 0.06 }],
    ["loops", { loop: true }],
  ])("fails on %s past its limit", (name, fields) => {
    const rows = judge(reps({}), reps(fields));

    expect(verdict(rows, name)).toBe("fail");
    expect(compare(reps({}), reps(fields)).flip).toBe(false);
  });

  it("fails a task worse in 2 of 3 repetitions, and allows it in 1", () => {
    const legacy = reps({});
    const twice = reps({}).map((r) =>
      r.rep < 3 ? { ...r, success: false } : r,
    );
    const once = reps({}).map((r) =>
      r.rep === 1 ? { ...r, success: false } : r,
    );

    expect(
      judge(legacy, twice).find(
        (r) => r.name === "no task worse in 2 of 3 runs",
      ),
    ).toMatchObject({ verdict: "fail", checkpoint: "worse: task 1" });
    expect(verdict(judge(legacy, once), "no task worse in 2 of 3 runs")).toBe(
      "pass",
    );
  });

  it("doesn't flip a model and window with no legacy runs to compare with", () => {
    const { flip, text } = compare(reps({}), reps({ window: 128_000 }));

    expect(flip).toBe(false);
    expect(text).toContain("No legacy runs to compare with.");
  });
});
