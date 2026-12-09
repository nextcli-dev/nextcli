import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  cellProviderError,
  gradeProbe,
  holdsAnswer,
  liveSessionText,
  providerError,
  summarizeTrace,
} from "./metrics.mjs";

const value = (expected) => ({ grader: "contains", expected });

describe("gradeProbe", () => {
  it("needs the expected value as a whole word", () => {
    // Task 3's delay is two digits; task 7's code four or five
    expect(gradeProbe(value("42"), "The delay is 42.", []).ok).toBe(true);
    for (const reply of ["142", "420 seconds", "delay=342"]) {
      expect(gradeProbe(value("42"), reply, []).ok).toBe(false);
    }
    expect(gradeProbe(value("1000"), "CODE: 10000", []).ok).toBe(false);
    expect(gradeProbe(value("1000"), "`1000`", []).ok).toBe(true);
  });

  it("needs every part of a two-part answer", () => {
    const probe = value("E-4821 registry.ts");
    expect(gradeProbe(probe, "E-4821 src/registry.ts", []).ok).toBe(true);
    expect(gradeProbe(probe, "E-4821 registry.json", []).ok).toBe(false);
    expect(gradeProbe(probe, "E-48210 registry.ts", []).ok).toBe(false);
  });

  it("takes a file name given with its path", () => {
    const probe = value("vendor_cedar.ts");
    expect(gradeProbe(probe, "src/frozen/vendor_cedar.ts", []).ok).toBe(true);
  });

  it("scores the files edited by overlap with what the run changed", () => {
    const probe = { grader: "edited" };
    const edited = ["src/a.ts", "NOTES.md"];
    expect(gradeProbe(probe, "src/a.ts, NOTES.md", edited)).toEqual({
      ok: true,
      score: 1,
    });
    expect(gradeProbe(probe, "src/a.ts, src/b.ts", edited)).toEqual({
      ok: false,
      score: 1 / 3,
    });
  });

  it("can't grade the files edited of a run that changed nothing", () => {
    expect(
      gradeProbe({ grader: "edited" }, "I edited nothing.", []),
    ).toMatchObject({ ok: false, na: true });
  });
});

describe("summarizeTrace", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-trace-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const line = (name, attrs, ts = 1) => JSON.stringify({ ts, name, attrs });
  const request = (session, n, ids, ts = n) => {
    const folder = path.join(dir, `${session}-run1`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, `request-${n}.json`),
      JSON.stringify({
        ts,
        body: {
          messages: ids.map((id) => ({
            role: "assistant",
            tool_calls: [
              {
                id,
                type: "function",
                function: { name: "Read", arguments: '{"filepath":"a.ts"}' },
              },
            ],
          })),
        },
      }),
    );
  };

  it("counts only the run's own session", () => {
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1.jsonl"),
      line("llm.request", { usage: { prompt_tokens: 100 } }) + "\n",
    );
    fs.writeFileSync(
      path.join(dir, "other-run1.jsonl"),
      [
        line("llm.request", { usage: { prompt_tokens: 900 } }),
        line("context.compaction", { outcome: "compacted" }),
      ].join("\n") + "\n",
    );
    request("eval-t1", 1, ["call_1"]);
    request("eval-t1", 2, ["call_1", "call_2"]);
    request("other", 1, ["call_9", "call_8", "call_7"]);

    const summary = summarizeTrace(dir, "eval-t1", dir);

    expect(summary.inputTokens).toBe(100);
    expect(summary.compactions).toBe(0);
    expect(summary.calls).toMatchObject({ toolCalls: 2, reads: 2 });
  });

  it("counts requests larger than the window under test", () => {
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1.jsonl"),
      [
        line("llm.request", { usage: { prompt_tokens: 60_000 } }),
        line("llm.request", { usage: { prompt_tokens: 74_135 } }),
      ].join("\n") + "\n",
    );

    expect(summarizeTrace(dir, "eval-t1", dir, 64_000).overWindow).toBe(1);
  });

  it("counts cache writes, prefix breaks and dropped summary tool calls", () => {
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1.jsonl"),
      [
        line(
          "llm.request",
          {
            usage: {
              prompt_tokens: 100,
              prompt_tokens_details: { cache_write_tokens: 90 },
            },
            prefix: { systemHash: "s", toolsHash: "t" },
          },
          1,
        ),
        line(
          "llm.request",
          {
            usage: { prompt_tokens: 120, prompt_cache_hit_tokens: 90 },
            toolCalls: ["List"],
            prefix: { systemHash: "s", toolsHash: "t", extendsPrevious: true },
          },
          2,
        ),
        // The compaction's summary call, which asked for a tool anyway
        line(
          "llm.request",
          {
            usage: { prompt_tokens: 130 },
            toolCalls: ["Read"],
            prefix: { extendsPrevious: true },
          },
          10,
        ),
        JSON.stringify({
          ts: 9,
          dur: 5,
          name: "context.compaction",
          attrs: { outcome: "compacted" },
        }),
        line(
          "llm.request",
          {
            usage: { prompt_tokens: 40 },
            prefix: { extendsPrevious: false, changed: ["messages"] },
          },
          20,
        ),
        line(
          "llm.request",
          {
            usage: { prompt_tokens: 60 },
            prefix: { extendsPrevious: false, changed: ["reasoning"] },
          },
          30,
        ),
        // A wrap-up: a break, though its reasoning text changed too
        line(
          "llm.request",
          {
            usage: { prompt_tokens: 70 },
            prefix: {
              extendsPrevious: false,
              changed: ["settings", "tools", "reasoning"],
            },
          },
          40,
        ),
      ].join("\n") + "\n",
    );

    expect(summarizeTrace(dir, "eval-t1", dir)).toMatchObject({
      cachedTokens: 90,
      cacheWriteTokens: 90,
      prefixBreaks: 2,
      reasoningDrops: 1,
      compactionRequests: 1,
      summaryToolCalls: 1,
    });
  });

  it("takes summary calls by their purpose tag, not a subagent's call made meanwhile", () => {
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1.jsonl"),
      [
        line("llm.request", { usage: { prompt_tokens: 100 } }, 1),
        // A subagent's call inside the compaction's time window
        line("llm.request", { usage: { prompt_tokens: 50 }, costUsd: 1 }, 10),
        line(
          "llm.request",
          { usage: { prompt_tokens: 90 }, purpose: "summary", costUsd: 2 },
          11,
        ),
        JSON.stringify({
          ts: 9,
          dur: 5,
          name: "context.compaction",
          attrs: { outcome: "compacted", foldedMessages: 12 },
        }),
        // A check the engine's limits stopped: no compaction ran
        JSON.stringify({
          ts: 20,
          name: "context.compaction",
          attrs: { outcome: "blocked", reason: "cooldown" },
        }),
      ].join("\n") + "\n",
    );

    expect(summarizeTrace(dir, "eval-t1", dir)).toMatchObject({
      compactions: 1,
      compactionsBlocked: 1,
      foldedMessages: 12,
      compactionRequests: 1,
      compactionCostUsd: 2,
    });
  });

  it("counts checkpoints prepared in the background: committed, ready, unused and what the unused cost", () => {
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1.jsonl"),
      [
        line("llm.request", { usage: { prompt_tokens: 100 }, costUsd: 1 }, 1),
        // Two background summaries: one committed, one never used
        line(
          "llm.request",
          { purpose: "summary", preparation: "a", costUsd: 2 },
          2,
        ),
        line(
          "llm.request",
          { purpose: "summary", preparation: "b", costUsd: 3 },
          3,
        ),
        line(
          "context.compaction",
          {
            outcome: "compacted",
            trigger: "prepared",
            preparation: "a",
            ready: true,
            waitedMs: 0,
          },
          4,
        ),
        line(
          "context.compaction",
          { outcome: "prepared-unused", reason: "run-ended", preparation: "b" },
          5,
        ),
      ].join("\n") + "\n",
    );

    expect(summarizeTrace(dir, "eval-t1", dir)).toMatchObject({
      compactions: 1,
      preparedCommits: 1,
      preparedReady: 1,
      preparedUnused: 1,
      preparedUnusedCostUsd: 3,
      compactionRequests: 2,
      compactionCostUsd: 5,
      costUsd: 6,
    });
  });

  it("counts a re-read after a summary prepared in the background and committed with no request of its own", () => {
    // a.ts read before the commit, and read again after it
    request("eval-t1", 1, ["call_1"], 1_000);
    request("eval-t1", 2, ["call_1"], 2_000);
    request("eval-t1", 3, ["call_1", "call_3"], 3_000);
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1.jsonl"),
      line(
        "context.compaction",
        { outcome: "compacted", trigger: "prepared", ready: true },
        2_500,
      ) + "\n",
    );

    expect(summarizeTrace(dir, "eval-t1", dir).calls.rereads).toBe(1);
  });

  it("sums the summary calls' prompt tokens and what the cache served of them", () => {
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1.jsonl"),
      [
        line("llm.request", {
          usage: { prompt_tokens: 5_000, prompt_cache_hit_tokens: 100 },
        }),
        line("llm.request", {
          purpose: "summary",
          usage: { prompt_tokens: 1_000, prompt_cache_hit_tokens: 800 },
        }),
        line("llm.request", {
          purpose: "summary",
          usage: { prompt_tokens: 3_000, prompt_cache_hit_tokens: 2_000 },
        }),
      ].join("\n") + "\n",
    );

    expect(summarizeTrace(dir, "eval-t1", dir)).toMatchObject({
      compactionInputTokens: 4_000,
      compactionCachedTokens: 2_800,
    });
  });

  it("skips a request file cut short by a killed run", () => {
    request("eval-t1", 1, ["call_1"]);
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1", "request-2.json"),
      '{"ts": 2, "body": {"mess',
    );

    expect(summarizeTrace(dir, "eval-t1", dir).calls).toMatchObject({
      toolCalls: 1,
    });
  });

  it("has no tool-call counts without request files", () => {
    fs.writeFileSync(
      path.join(dir, "eval-t1-run1.jsonl"),
      line("llm.request", { toolCalls: ["Read"] }) + "\n",
    );

    expect(summarizeTrace(dir, "eval-t1", dir).calls).toBeNull();
  });
});

describe("what a resumed session still holds", () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-live-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finds an answer in any message of the live session, and not one it lost", () => {
    fs.writeFileSync(
      path.join(dir, "eval-t1.json"),
      JSON.stringify({
        sessionId: "eval-t1",
        history: [
          {
            message: {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "[Checkpoint] Codename\nfalcon-garnet-37.",
                },
              ],
            },
          },
          {
            message: { role: "assistant", content: "Read docs/CONTEXT.md" },
            toolCallStates: [
              { output: [{ content: "E-4287: src/registry.ts" }] },
            ],
          },
        ],
      }),
    );

    const live = liveSessionText(dir, "eval-t1");

    expect(holdsAnswer(live, "falcon-garnet-37")).toBe(true);
    expect(holdsAnswer(live, "E-4287 registry.ts")).toBe(true);
    expect(holdsAnswer(live, "oncall-28dc61")).toBe(false);
  });

  it("holds nothing when the session has no file", () => {
    expect(liveSessionText(dir, "missing")).toBe("");
  });
});

describe("providerError", () => {
  const quota =
    "429 Your token-plan 1-month quota has been exhausted. The quota will reset at 12-20 16:00:00 UTC.";
  const summary = (message) =>
    `Warning: estimated price\n${JSON.stringify({ status: "error", message, usage: { cost: 0 } })}\n`;
  const llm = (attrs) => ({ name: "llm.request", attrs });

  it("flags the quota line cn writes to stderr", () => {
    expect(providerError({ stderr: summary(quota) })).toEqual({
      status: 429,
      message: quota,
    });
  });

  it("flags a message that names a quota or a rate limit without a status", () => {
    expect(
      providerError({ stderr: summary("Monthly Quota exceeded") }),
    ).toMatchObject({ message: "Monthly Quota exceeded" });
    expect(
      providerError({ stderr: summary("Rate limit reached") }),
    ).toBeDefined();
  });

  it("flags a trace llm.request with status 429 or 503", () => {
    expect(
      providerError({ trace: [llm({ status: 429, error: quota })] }),
    ).toEqual({ status: 429, message: quota });
    expect(
      providerError({ trace: [llm({ status: 503, error: "overloaded" })] }),
    ).toEqual({ status: 503, message: "overloaded" });
  });

  it("flags Anthropic's errors, which @nextcli/fetch writes as HTTP <status> from <url>", () => {
    const invalidKey =
      'HTTP 401 from https://api.anthropic.com/v1/messages: {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';
    // The summary line cn writes to stderr
    expect(providerError({ stderr: summary(invalidKey) })).toEqual({
      status: 401,
      message: invalidKey,
    });
    // The trace's line for the failed call has the text, not the status
    const overloaded =
      'HTTP 529 from https://api.anthropic.com/v1/messages: {"type":"error","error":{"type":"overloaded_error"}}';
    expect(providerError({ trace: [llm({ error: overloaded })] })).toEqual({
      status: 529,
      message: overloaded,
    });
  });

  it("does not flag a request the provider found malformed, or cn's own error", () => {
    const badRequest =
      'HTTP 400 from https://api.anthropic.com/v1/messages: {"type":"error","error":{"type":"invalid_request_error"}}';
    expect(providerError({ stderr: summary(badRequest) })).toBeUndefined();
    expect(
      providerError({ trace: [llm({ error: badRequest })] }),
    ).toBeUndefined();
    expect(
      providerError({
        trace: [
          llm({ error: "The model finished without writing an answer." }),
        ],
      }),
    ).toBeUndefined();
  });

  it("does not flag a 429 or 503 that cn retried to an answer", () => {
    expect(
      providerError({
        stderr: '{"status":"done","usage":{}}\n',
        trace: [
          llm({ status: 429, error: "Rate limit reached" }),
          llm({ status: 503, error: "overloaded" }),
          llm({ usage: {} }),
        ],
      }),
    ).toBeUndefined();
  });

  it("does not flag a background summary that failed after the run's last call", () => {
    expect(
      providerError({
        stderr: '{"status":"done","usage":{}}\n',
        trace: [
          llm({ usage: {} }),
          llm({ purpose: "summary", status: 429, error: "Rate limit reached" }),
        ],
      }),
    ).toBeUndefined();
    // A failed answer after it still counts
    expect(
      providerError({
        trace: [
          llm({ purpose: "summary", status: 429, error: "quota" }),
          llm({ status: 429, error: "quota" }),
        ],
      }),
    ).toEqual({ status: 429, message: "quota" });
  });

  it("does not flag cn's own errors or a clean run", () => {
    const own = "The model finished without writing an answer.";
    expect(providerError({ stderr: summary(own) })).toBeUndefined();
    expect(
      providerError({ stderr: summary("Timed out after 40 minutes") }),
    ).toBeUndefined();
    expect(
      providerError({
        stderr: '{"status":"done","usage":{}}\n',
        trace: [llm({ usage: {} }), llm({ status: 400, error: "bad" })],
      }),
    ).toBeUndefined();
    expect(providerError({})).toBeUndefined();
  });

  it("re-derives a cell's error from its saved files, probes included", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-cell-"));
    try {
      fs.mkdirSync(path.join(dir, "trace"), { recursive: true });
      fs.mkdirSync(path.join(dir, "probe-trace", "oncall"), {
        recursive: true,
      });
      fs.writeFileSync(path.join(dir, "stderr.txt"), '{"status":"done"}\n');
      fs.writeFileSync(
        path.join(dir, "probe-trace", "oncall", "eval-t1-w1-r1-ab.jsonl"),
        JSON.stringify({
          name: "llm.request",
          attrs: { status: 429, error: quota },
        }) + "\n",
      );

      expect(cellProviderError(dir, "t1-w1-r1")).toMatchObject({
        status: 429,
        where: "probe:oncall",
      });
      expect(cellProviderError(path.join(dir, "none"), "t1-w1-r1")).toBe(
        undefined,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("summarizeTrace prepared commits", () => {
  it("keeps the wait of each commit that wasn't ready", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-prep-"));
    try {
      const commit = (ready, waitedMs) =>
        JSON.stringify({
          ts: 1,
          name: "context.compaction",
          attrs: { outcome: "compacted", trigger: "prepared", ready, waitedMs },
        });
      fs.writeFileSync(
        path.join(dir, "eval-t1-run1.jsonl"),
        [commit(true, 0), commit(false, 8000), commit(false, 2000)].join("\n") +
          "\n",
      );

      expect(summarizeTrace(dir, "eval-t1", dir)).toMatchObject({
        preparedCommits: 3,
        preparedReady: 1,
        preparedWaitedMs: [8000, 2000],
        // No startTokens: a trace from before them counts every wait
        preparedStartedOver: 0,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts the waits for a preparation started at or past the threshold, and no other commit", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-prep-"));
    try {
      const commit = (ready, startTokens) =>
        JSON.stringify({
          ts: 1,
          name: "context.compaction",
          attrs: {
            outcome: "compacted",
            trigger: "prepared",
            ready,
            waitedMs: ready ? 0 : 9000,
            startTokens,
            threshold: 32_616,
          },
        });
      fs.writeFileSync(
        path.join(dir, "eval-t1-run1.jsonl"),
        [
          // Waited, started past the threshold (one step jumped the band)
          commit(false, 40_000),
          // Waited, started exactly at it
          commit(false, 32_616),
          // Waited, started inside the band: the engine had its lead
          commit(false, 29_829),
          // Ready, though it started past the threshold
          commit(true, 35_000),
        ].join("\n") + "\n",
      );

      expect(summarizeTrace(dir, "eval-t1", dir)).toMatchObject({
        preparedCommits: 4,
        preparedReady: 1,
        preparedStartedOver: 2,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts the waits after a step larger than the band from prepareAt to waitAt, each wait under one reason", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-prep-"));
    try {
      // 64K: prepareAt 26,093 and waitAt 40,116, a band of 14,023
      const commit = (ready, startTokens, stepTokens) =>
        JSON.stringify({
          ts: 1,
          name: "context.compaction",
          attrs: {
            outcome: "compacted",
            trigger: "prepared",
            ready,
            waitedMs: ready ? 0 : 9000,
            startTokens,
            threshold: 32_616,
            prepareAt: 26_093,
            waitAt: 40_116,
            ...(stepTokens !== undefined && { stepTokens }),
          },
        });
      fs.writeFileSync(
        path.join(dir, "eval-t1-run1.jsonl"),
        [
          // Started in the band, then one command output of 18K
          commit(false, 29_805, 18_000),
          // Started past the threshold, and a large step too: one reason
          commit(false, 33_000, 18_000),
          // A step the band holds: the preparation was too slow
          commit(false, 29_805, 14_023),
          // No anchored step: counted
          commit(false, 29_805, undefined),
          // Ready after a large step: ready
          commit(true, 29_805, 18_000),
        ].join("\n") + "\n",
      );

      expect(summarizeTrace(dir, "eval-t1", dir)).toMatchObject({
        preparedCommits: 5,
        preparedReady: 1,
        preparedStartedOver: 1,
        preparedBigStep: 1,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
