import { describe, expect, it } from "vitest";

import { buildReport, latestRows } from "./report.mjs";

const run = (fields) => ({
  label: "checkpoint",
  model: "qwen",
  window: 64_000,
  task: 1,
  taskName: "rename",
  rep: 1,
  success: true,
  costUsd: 1,
  wallMs: 10_000,
  probeCostUsd: 0.5,
  ...fields,
});
const bad = { invalid: true, success: false, costUsd: 0, wallMs: 150_000 };

describe("the report", () => {
  it("keeps the last valid row of each cell, and an invalid one only where none is valid", () => {
    const rows = latestRows([
      run({ rep: 1, ...bad }),
      run({ rep: 1, costUsd: 2 }),
      run({ rep: 2, costUsd: 3 }),
      run({ rep: 2, ...bad }),
      run({ rep: 3, ...bad }),
    ]);

    expect(rows.map((r) => [r.rep, r.costUsd, !!r.invalid])).toEqual([
      [1, 2, false],
      [2, 3, false],
      [3, 0, true],
    ]);
  });

  it("counts a cell once, and its metrics over the valid runs only", () => {
    const report = buildReport([
      run({ rep: 1, ...bad }),
      run({ rep: 1, costUsd: 2 }),
      run({ rep: 2, costUsd: 4 }),
      run({ rep: 3, ...bad }),
    ]);

    // runs 2, invalid 1, success 2/2; cost and wall time of the valid runs
    expect(report).toContain("| 1 rename | 2 | 1 | 2/2 |");
    expect(report).toContain("| 3 / 3 | 10 / 10 |");
    expect(report).toContain("2 valid runs.");
    // What the probes cost counts every row, voided ones included
    expect(report).toContain("cost $2.000 in total");
  });

  it("shows the prepared commits whose wait started past the threshold", () => {
    const report = buildReport([
      run({ rep: 1, preparedCommits: 2, preparedReady: 1 }),
      run({
        rep: 2,
        preparedCommits: 3,
        preparedReady: 0,
        preparedStartedOver: 3,
      }),
    ]);

    expect(report).toContain(
      "| prepared | prepared ready | started over | big step |",
    );
    // median / mean of each, over the runs that have it
    expect(report).toContain("| 2.5 / 2.5 | 0.5 / 0.5 | 3 / 3 |");
  });
});
