import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseOnly, recordedError, resumeCommand, validCells } from "./run.mjs";

describe("recordedError", () => {
  it("redacts the run's secrets and anything that looks like a key, and cuts the message", () => {
    const own = "plan-key-0123456789";
    const redact = (text) => text.split(own).join("[redacted]");
    const recorded = recordedError(
      {
        status: 401,
        message: `401 Incorrect API key provided: sk-proj-abcdef1234567890XYZ (${own})${"x".repeat(600)}`,
      },
      "run",
      redact,
    );

    expect(recorded.status).toBe(401);
    expect(recorded.where).toBe("run");
    expect(recorded.message).not.toContain("sk-proj-abcdef");
    expect(recorded.message).not.toContain(own);
    expect(recorded.message).toContain("[redacted]");
    expect(recorded.message.length).toBeLessThanOrEqual(500);
  });
});

describe("--only", () => {
  it("takes exact cells within the selected tasks, windows and reps", () => {
    const only = parseOnly(
      ["t5-w64000-r1", "t6-w48000-r2"],
      [5, 6],
      [64000, 48000],
      2,
    );

    expect([...only]).toEqual(["t5-w64000-r1", "t6-w48000-r2"]);
  });

  it("refuses a cell outside the selection", () => {
    expect(() => parseOnly(["t7-w64000-r1"], [5, 6], [64000], 2)).toThrow(
      /t7-w64000-r1/,
    );
    expect(() => parseOnly(["t5-w64000-r3"], [5], [64000], 2)).toThrow();
    expect(() => parseOnly(["t5-w1-r1"], [5], [64000], 2)).toThrow();
  });
});

describe("--resume", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-resume-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const quota =
    "429 Your token-plan 1-month quota has been exhausted. The quota will reset at 12-20 16:00:00 UTC.";
  const rows = (...list) =>
    fs.writeFileSync(
      path.join(dir, "results.jsonl"),
      list.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
  const stderr = (runId, text) => {
    fs.mkdirSync(path.join(dir, runId), { recursive: true });
    fs.writeFileSync(path.join(dir, runId, "stderr.txt"), text);
  };

  it("skips a valid cell, runs again an invalid or errored one", () => {
    rows(
      { runId: "t1-w1-r1", success: true },
      { runId: "t1-w1-r2", success: false, invalid: true },
      { runId: "t1-w1-r3", success: false, error: "boom" },
    );

    expect([...validCells(dir)]).toEqual(["t1-w1-r1"]);
  });

  it("judges a row without the flag from its cell's files", () => {
    rows(
      { runId: "t1-w1-r1", success: true },
      { runId: "t1-w1-r2", success: true },
    );
    stderr("t1-w1-r1", '{"status":"done"}\n');
    stderr("t1-w1-r2", JSON.stringify({ status: "error", message: quota }));

    expect([...validCells(dir)]).toEqual(["t1-w1-r1"]);
  });

  it("lets a later valid row replace an earlier invalid one", () => {
    rows(
      { runId: "t1-w1-r1", invalid: true },
      { runId: "t1-w1-r1", success: true, invalid: false },
    );

    expect([...validCells(dir)]).toEqual(["t1-w1-r1"]);
  });

  it("has no valid cell without a results file", () => {
    expect(validCells(dir).size).toBe(0);
  });

  it("builds the command that continues a run", () => {
    expect(
      resumeCommand(["--model", "m", "--label", "a b", "--resume"], "/o/out"),
    ).toBe(
      "node eval/context/run.mjs --model m --label 'a b' --out /o/out --resume",
    );
    expect(resumeCommand(["--out", "x"], "/o/out")).toBe(
      "node eval/context/run.mjs --out x --resume",
    );
  });
});
