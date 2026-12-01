import { EventEmitter } from "events";

import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";

import { addCommonOptions } from "../shared-options.js";

import type { ReviewResult } from "./review/renderReport.js";
import { reviewOptions } from "./review/reviewOptions.js";
import { reviewExitCode, runReviewInWorker } from "./review.js";

const fork = vi.hoisted(() => vi.fn());

vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fork,
}));
vi.mock("../util/logger.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logger: { debug: vi.fn(), getLevel: () => "verbose" },
}));

describe("runReviewInWorker", () => {
  it("passes the log level to the worker, which never parses flags", async () => {
    fork.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        send: vi.fn(),
        kill: vi.fn(),
      });
      queueMicrotask(() =>
        child.emit("message", {
          type: "result",
          result: { patch: "", agentOutput: "", duration: 1 },
        }),
      );
      return child;
    });

    await runReviewInWorker(
      "agent",
      "/tmp/worktree",
      { changedFiles: [] } as any,
      {},
    );

    expect(fork.mock.calls[0][2].env).toMatchObject({
      NEXTCLI_LOG_LEVEL: "verbose",
    });
  });

  it("passes the restrictions and limits to the worker, and nothing that adds access", async () => {
    let sent: any;
    fork.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        send: vi.fn((message: unknown) => {
          sent = message;
          queueMicrotask(() =>
            child.emit("message", {
              type: "result",
              result: { patch: "", agentOutput: "", duration: 1 },
            }),
          );
        }),
        kill: vi.fn(),
      });
      queueMicrotask(() => child.emit("message", { type: "ready" }));
      return child;
    });

    await runReviewInWorker(
      "agent",
      "/tmp/worktree",
      { changedFiles: [] } as any,
      {
        allow: ["Bash"],
        auto: true,
        passEnv: ["GH_TOKEN"],
        allowPrivateFetch: true,
        exclude: ["Write"],
        ask: ["Bash(git log*)"],
        maxTurns: "3",
        maxSessionTokens: "1000",
        maxCost: "0.5",
        maxTime: "60",
        effort: "low",
      },
    );

    expect(sent.type).toBe("run-review");
    expect(sent.config.options).toMatchObject({
      exclude: ["Write"],
      ask: ["Bash(git log*)"],
      maxTurns: "3",
      maxSessionTokens: "1000",
      maxCost: "0.5",
      maxTime: "60",
      effort: "low",
    });
    for (const key of ["allow", "auto", "passEnv", "allowPrivateFetch"]) {
      expect(sent.config.options).not.toHaveProperty(key);
    }
  });

  it("stops a worker that runs past --max-time and its margin", async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {
        send: vi.fn(),
        kill: vi.fn(),
      });
      fork.mockImplementation(() => child);

      const pending = runReviewInWorker(
        "agent",
        "/tmp/worktree",
        { changedFiles: [] } as any,
        { maxTime: "600" },
      );
      // Past the default five minutes, still within --max-time
      await vi.advanceTimersByTimeAsync(400_000);
      expect(child.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(260_000);
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      expect((await pending).error).toBe("Review timed out after 660 seconds");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reviewOptions", () => {
  /** The root command's options and a review subcommand, as in index.ts */
  function parse(argv: string[]) {
    const program = addCommonOptions(new Command())
      .option("-p, --print")
      .option("--format <format>");
    let subOptions: Record<string, unknown> = {};
    program
      .command("review")
      .option("--base <ref>")
      .action((options) => {
        subOptions = options;
      });
    program.parse(["review", ...argv], { from: "user" });
    return () => reviewOptions(program, subOptions);
  }

  it("takes the root options that restrict or limit a review", () => {
    const options = parse([
      "--exclude",
      "Write",
      "--max-cost",
      "1",
      "--max-turns",
      "5",
      "--format",
      "json",
      "--base",
      "main",
    ])();

    expect(options).toMatchObject({
      exclude: ["Write"],
      maxCost: "1",
      maxTurns: "5",
      format: "json",
      base: "main",
    });
  });

  it("takes --readonly for a review that only reads", () => {
    expect(parse(["--readonly"])().readonly).toBe(true);
  });

  it.each([
    [["--allow", "Bash"], "--allow"],
    [["--auto"], "--auto"],
    [["--pass-env", "GH_TOKEN"], "--pass-env"],
    [["--allow-private-fetch"], "--allow-private-fetch"],
    [["--prompt", "x"], "--prompt"],
  ])("refuses %j instead of dropping it", (argv, flag) => {
    expect(parse(argv)).toThrow(`cn review doesn't take ${flag}`);
  });

  it("names every refused option", () => {
    expect(parse(["--allow", "Bash", "--pass-env", "X"])).toThrow(
      "cn review doesn't take --allow, --pass-env.",
    );
  });
});

describe("reviewExitCode", () => {
  const result = (overrides: Partial<ReviewResult>): ReviewResult => ({
    agent: "a.md",
    name: "A",
    status: "pass",
    patch: "",
    output: "",
    duration: 1,
    ...overrides,
  });

  it("is 0 when every check passed", () => {
    expect(reviewExitCode([result({})])).toBe(0);
  });

  it("is 3 when a check stopped at a limit and none failed", () => {
    expect(reviewExitCode([result({}), result({ limitReached: "cost" })])).toBe(
      3,
    );
    expect(
      reviewExitCode([
        result({ status: "error", error: "stopped", limitReached: "turns" }),
      ]),
    ).toBe(3);
  });

  it("is 3 for a check that says it didn't look at everything", () => {
    expect(reviewExitCode([result({}), result({ status: "incomplete" })])).toBe(
      3,
    );
  });

  it("is 1 when a check failed or errored, even if another hit a limit", () => {
    expect(
      reviewExitCode([
        result({ status: "fail", patch: "x" }),
        result({ limitReached: "cost" }),
      ]),
    ).toBe(1);
    expect(reviewExitCode([result({ status: "error", error: "boom" })])).toBe(
      1,
    );
  });
});
