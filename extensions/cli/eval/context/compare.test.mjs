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

describe("provider errors", () => {
  const bad = { invalid: true, providerError: { status: 429, message: "q" } };

  it("drops a cell from both sides when either run is invalid", () => {
    const legacy = reps({ costUsd: 1 });
    const checkpoint = reps({ costUsd: 2 }).map((r) =>
      r.rep === 2 ? { ...r, ...bad } : r,
    );

    const { text } = compare(legacy, checkpoint);

    expect(text).toContain("(2 legacy runs, 2 checkpoint runs)");
    expect(text).toContain("| cost | $2.00 | $4.00 (2.00x)");
    // and the other way: a legacy cell that is invalid
    const other = compare(
      legacy.map((r) => (r.rep === 1 ? { ...r, ...bad } : r)),
      reps({ costUsd: 2 }),
    ).text;
    expect(other).toContain("(2 legacy runs, 2 checkpoint runs)");
  });

  it("doesn't decide the flip when a task has fewer than two valid repetitions on both sides", () => {
    // The provider voided two of task 2's three cells
    const legacy = [...reps({}), ...reps({ task: 2 })];
    const checkpoint = [
      ...reps({}),
      ...reps({ task: 2 }).map((r) => (r.rep === 3 ? r : { ...r, ...bad })),
    ];

    const { flip, text } = compare(legacy, checkpoint);

    expect(flip).toBe(false);
    expect(text).toContain("Too few valid cells to decide: task 2");
    // One voided cell of three leaves enough
    const one = compare(
      legacy,
      [...reps({}), ...reps({ task: 2 })].map((r) =>
        r.task === 2 && r.rep === 1 ? { ...r, ...bad } : r,
      ),
    );
    expect(one.flip).toBe(true);
  });

  it("takes a later valid re-run over an earlier invalid row", () => {
    const legacy = reps({});
    const first = reps({}).map((r) => (r.rep === 3 ? { ...r, ...bad } : r));
    const rerun = run({ rep: 3, costUsd: 3 });

    const { text } = compare(legacy, [...first, rerun]);

    expect(text).toContain("(3 legacy runs, 3 checkpoint runs)");
    expect(text).not.toContain("skipped");
    expect(text).toContain("| cost | $3.00 | $5.00 (1.67x)");

    // an invalid row after a valid one doesn't replace it
    const after = compare(legacy, [
      ...first,
      rerun,
      { ...rerun, ...bad, costUsd: 9 },
    ]).text;
    expect(after).toContain("(3 legacy runs, 3 checkpoint runs)");
    expect(after).toContain("| cost | $3.00 | $5.00 (1.67x)");
  });

  it("shows how many cells it skipped in the header", () => {
    const checkpoint = reps({}).map((r) =>
      r.rep === 1 ? { ...r, ...bad } : r,
    );

    const { text } = compare(reps({}), checkpoint);

    expect(text).toContain(
      "(2 legacy runs, 2 checkpoint runs) (1 cells skipped: provider errors or missing)",
    );
  });

  it("skips a cell the other side never ran", () => {
    const { text } = compare(reps({}).slice(0, 2), reps({}));

    expect(text).toContain("(1 cells skipped: provider errors or missing)");
  });

  it("has nothing to judge when no cell is valid on both sides", () => {
    const { flip, text } = compare(
      reps({}),
      reps({}).map((r) => ({ ...r, ...bad })),
    );

    expect(flip).toBe(false);
    expect(text).toContain("No cell has a valid run on both sides.");
  });
});

describe("prepared commits not ready", () => {
  it("prints how many there were and the median wait", () => {
    const checkpoint = reps({
      preparedCommits: 2,
      preparedReady: 1,
      preparedWaitedMs: [4_000],
    }).map((r) => (r.rep === 1 ? { ...r, preparedWaitedMs: [10_000] } : r));

    const { text } = compare(reps({}), checkpoint);

    expect(text).toContain(
      "Prepared commits not ready: 3 of 6, median wait 4.0 s.",
    );
  });

  it("prints nothing when no commit was prepared", () => {
    expect(compare(reps({}), reps({})).text).not.toContain("not ready");
  });

  it("says how many waits started past the threshold", () => {
    const checkpoint = reps({
      preparedCommits: 2,
      preparedReady: 0,
      preparedWaitedMs: [4_000, 6_000],
      preparedStartedOver: 1,
    });

    const { text } = compare(reps({}), checkpoint);

    expect(text).toContain(
      "Prepared commits not ready: 6 of 6 (3 started past the threshold: not counted), median wait 5.0 s.",
    );
  });

  it("says how many came after a step larger than the band", () => {
    const checkpoint = reps({
      preparedCommits: 3,
      preparedReady: 1,
      preparedWaitedMs: [4_000, 6_000],
      preparedStartedOver: 1,
      preparedBigStep: 1,
    });

    const { text } = compare(reps({}), checkpoint);

    expect(text).toContain(
      "Prepared commits not ready: 6 of 9 (3 started past the threshold, 3 after a step larger than the band: not counted), median wait 5.0 s.",
    );
  });
});

describe("prepared commits ready", () => {
  it("leaves out the waits for a preparation started past the threshold", () => {
    // 3 of 5 ready fails; 2 of the waits started past the threshold
    const rows = judge(
      reps({}),
      reps({ preparedCommits: 5, preparedReady: 3, preparedStartedOver: 2 }),
    );

    const row = rows.find((r) => r.name === "prepared commits ready");
    expect(row).toMatchObject({ checkpoint: "100%", verdict: "pass" });
    expect(row.rule).toContain("past the threshold");
  });

  it("leaves out the waits after a step larger than the band", () => {
    // 1 ready of 3 fails; the 2 waits came after steps larger than the band
    const rows = judge(
      reps({}),
      reps({ preparedCommits: 3, preparedReady: 1, preparedBigStep: 2 }),
    );

    const row = rows.find((r) => r.name === "prepared commits ready");
    expect(row).toMatchObject({ checkpoint: "100%", verdict: "pass" });
    expect(row.rule).toContain("a step larger than the band");
  });

  it("still fails on the waits a preparation started in time didn't avoid", () => {
    // 3 ready of the 4 that started in time is 75%
    const rows = judge(
      reps({}),
      reps({ preparedCommits: 5, preparedReady: 3, preparedStartedOver: 1 }),
    );

    expect(verdict(rows, "prepared commits ready")).toBe("fail");
  });

  it("judges nothing when every commit waited for one started past the threshold", () => {
    const rows = judge(
      reps({}),
      reps({ preparedCommits: 2, preparedReady: 0, preparedStartedOver: 2 }),
    );

    expect(verdict(rows, "prepared commits ready")).toBe("n/a");
  });
});
