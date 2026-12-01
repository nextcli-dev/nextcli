import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { renderReport, type ReviewResult } from "./renderReport.js";

const options = {
  baseBranch: "main",
  changedFileCount: 1,
  format: "text" as const,
};

function result(overrides: Partial<ReviewResult>): ReviewResult {
  return {
    agent: ".claude/checks/security.md",
    name: "Security Review",
    status: "pass",
    patch: "",
    output: "",
    duration: 1.25,
    ...overrides,
  };
}

describe("renderReport (text)", () => {
  let wasTTY: boolean | undefined;

  beforeEach(() => {
    wasTTY = process.stdout.isTTY;
  });

  afterEach(() => {
    process.stdout.isTTY = wasTTY as true;
  });

  describe("off a terminal (CI, a pipe)", () => {
    beforeEach(() => {
      process.stdout.isTTY = undefined as unknown as true;
    });

    it("names a passing check and says the review passed", () => {
      const report = renderReport([result({})], options);

      expect(report).toContain("✓ Security Review (1.3s)");
      expect(report).toContain("1 of 1 reviews passed.");
      expect(report).not.toContain("nextcli.dev");
      expect(report).not.toContain("Tip:");
    });

    it("lists every check and gives details for a failure", () => {
      const report = renderReport(
        [
          result({}),
          result({
            name: "Style",
            status: "fail",
            output: "A line is too long.",
            patch: "--- a/a.ts\n+++ b/a.ts\n",
          }),
          result({ name: "Docs", status: "error", error: "timed out" }),
        ],
        options,
      );

      expect(report).toContain("✓ Security Review (1.3s)");
      expect(report).toContain("✗ Style (1.3s)");
      expect(report).toContain("✗ Docs (1.3s, error)");
      expect(report).toContain("A line is too long.");
      expect(report).toContain("Error: timed out");
      expect(report).toContain("2 of 3 reviews failed.");
      expect(report).not.toContain("reviews passed");
    });
  });

  describe("a check that didn't finish", () => {
    const unfinished = [
      result({}),
      result({ name: "Style", status: "incomplete", limitReached: "cost" }),
      result({
        name: "Docs",
        status: "incomplete",
        verdict: {
          verdict: "PASS",
          summary: "Checked half.",
          complete: false,
          findings: [],
        },
      }),
    ];

    it("isn't counted as passed", () => {
      process.stdout.isTTY = undefined as unknown as true;

      const report = renderReport(unfinished, options);

      expect(report).toContain("◐ Style (1.3s, stopped at --max-cost)");
      expect(report).toContain("◐ Docs (1.3s, incomplete)");
      expect(report).toContain("1 of 3 reviews passed; 2 didn't finish.");
      expect(
        JSON.parse(renderReport(unfinished, { ...options, format: "json" }))
          .summary,
      ).toEqual({ total: 3, passed: 1, failed: 0, errored: 0, incomplete: 2 });
    });

    it("says why on a terminal, where there are no per-check lines", () => {
      process.stdout.isTTY = true;

      const report = renderReport(unfinished, options);

      expect(report).toContain(
        "Style didn't finish: it stopped at --max-cost.",
      );
      expect(report).toContain(
        "Docs didn't finish: it stopped before it looked at every changed file.",
      );
    });
  });

  it("on a terminal leaves the per-check lines to the live table", () => {
    process.stdout.isTTY = true;

    const report = renderReport([result({})], options);

    expect(report).not.toContain("✓ Security Review");
    expect(report).toContain("1 of 1 reviews passed.");
  });
});

describe("renderReport (read-only verdicts)", () => {
  it("lists a failed check's findings", () => {
    const report = renderReport(
      [
        result({
          status: "fail",
          output: '{"verdict": "FAIL"}',
          verdict: {
            verdict: "FAIL",
            summary: "A secret is committed.",
            complete: false,
            findings: [
              {
                file: "src/config.ts",
                line: 12,
                title: "Hardcoded API key",
                details: "Move it to the environment.",
              },
            ],
          },
        }),
      ],
      options,
    );

    expect(report).toContain("A secret is committed.");
    expect(report).toContain("- `src/config.ts:12` **Hardcoded API key**");
    expect(report).toContain("  Move it to the environment.");
    expect(report).toContain("stopped before it looked at every changed file");
    // The findings replace the raw answer
    expect(report).not.toContain('{"verdict"');
  });

  it("puts the verdict in the JSON report", () => {
    const verdict = {
      verdict: "PASS" as const,
      summary: "Fine.",
      complete: true,
      findings: [],
    };
    const report = JSON.parse(
      renderReport([result({ verdict })], { ...options, format: "json" }),
    );

    expect(report.reviews[0].verdict).toEqual(verdict);
  });
});

describe("renderReport (json)", () => {
  it("is the results and a summary", () => {
    const report = JSON.parse(
      renderReport([result({})], { ...options, format: "json" }),
    );

    expect(report.reviews).toHaveLength(1);
    expect(report.summary).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
      errored: 0,
      incomplete: 0,
    });
    expect(report).not.toHaveProperty("message");
  });

  it("says why a report has no results", () => {
    const report = JSON.parse(
      renderReport([], {
        ...options,
        format: "json",
        message: "No changes detected.",
      }),
    );

    expect(report.reviews).toEqual([]);
    expect(report.summary.total).toBe(0);
    expect(report.message).toBe("No changes detected.");
  });
});
