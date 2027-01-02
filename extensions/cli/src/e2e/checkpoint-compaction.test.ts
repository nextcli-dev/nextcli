import { promises as fs } from "fs";
import * as http from "http";
import path from "path";

import {
  cleanupTestContext,
  createTestContext,
  runCLI,
} from "../test-helpers/cli-helpers.js";
import {
  cleanupMockLLMServer,
  setupMockLLMTest,
  type MockLLMServer,
} from "../test-helpers/mock-llm-server.js";

interface Message {
  role: string;
  content?: unknown;
  tool_calls?: unknown[];
}

const SUMMARY = "## Goal\nRead the three logs. CHECKPOINT_SUMMARY";

function sse(res: http.ServerResponse, delta: object, promptTokens: number) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      usage: { prompt_tokens: promptTokens, completion_tokens: 5 },
    })}\n\n`,
  );
  res.write(`data: [DONE]\n\n`);
  res.end();
}

const readCall = (n: number, file: string) => ({
  tool_calls: [
    {
      index: 0,
      id: `call_${n}`,
      type: "function",
      function: { name: "Read", arguments: JSON.stringify({ filepath: file }) },
    },
  ],
});

const isSummaryRequest = (messages: Message[]) =>
  /Write a (new )?checkpoint/.test(String(messages.at(-1)?.content ?? ""));

const text = (messages: Message[]) => JSON.stringify(messages);

// Checkpoint compaction through the built cn: a small window, three large
// tool results, and a mock provider that records every request
describe("E2E: checkpoint compaction", () => {
  let context: any;
  let mockServer: MockLLMServer;
  let requests: Message[][];

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    requests = [];
    for (const name of ["a", "b", "c"]) {
      await fs.writeFile(
        path.join(context.testDir, `${name}.log`),
        `${name.toUpperCase()}_LOG_START\n${` line ${name}`.repeat(700)}\n`,
      );
    }
  });

  afterEach(async () => {
    if (mockServer) {
      await cleanupMockLLMServer(mockServer);
    }
    await cleanupTestContext(context);
  });

  /**
   * A config with a small window: 8K and a 1K answer reserve, threshold
   * 5,600, unless given
   */
  async function smallWindow(contextLength = 8_000, maxTokens = 1_000) {
    const config = await fs.readFile(context.configPath, "utf-8");
    await fs.writeFile(
      context.configPath,
      `${config}    defaultCompletionOptions:\n      contextLength: ${contextLength}\n      maxTokens: ${maxTokens}\n`,
    );
  }

  /**
   * The smallest window that prepares summaries beside the run's calls:
   * threshold 64,000, prepareAt 44,800, waitAt 71,500. With logs to match.
   */
  async function backgroundWindow() {
    await smallWindow(80_000, 1_000);
    for (const name of ["a", "b", "c"]) {
      await fs.writeFile(
        path.join(context.testDir, `${name}.log`),
        `${name.toUpperCase()}_LOG_START\n${` line ${name}`.repeat(8_000)}\n`,
      );
    }
  }

  async function run(
    extraArgs: string[] = [],
    env: Record<string, string> = {},
  ) {
    const traceDir = path.join(context.testDir, "traces");
    const result = await runCLI(context, {
      args: [
        "-p",
        "--auto",
        ...extraArgs,
        "--config",
        context.configPath,
        "Read a.log, b.log and c.log",
      ],
      timeout: 60000,
      env: {
        NEXTCLI_TRACE: "basic",
        NEXTCLI_TRACE_DIR: traceDir,
        ...env,
      },
    });
    const [file] = (await fs.readdir(traceDir)).filter((name) =>
      name.endsWith(".jsonl"),
    );
    const events = (await fs.readFile(path.join(traceDir, file!), "utf-8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { result, events };
  }

  it("prepares the checkpoint while a tool runs, folding the output the model read before it, and commits it with the steps since its cut verbatim", async () => {
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req, res) => {
        let body = "";
        req.on("data", (data) => (body += data));
        req.on("end", () => {
          const { messages } = JSON.parse(body) as { messages: Message[] };
          requests.push(messages);
          if (isSummaryRequest(messages)) {
            sse(res, { content: SUMMARY }, 4_000);
            return;
          }
          const reads = messages.filter((m) => m.role === "tool").length;
          const done = text(messages).includes("[Checkpoint]");
          // The provider's count runs above cn's estimate, as on Qwen
          const promptTokens = 3_000 + reads * 24_500;
          if (done) {
            sse(res, { content: "All three logs read. DONE" }, 3_000);
          } else {
            sse(res, readCall(reads + 1, `${"abc"[reads]}.log`), promptTokens);
          }
        });
      },
    });
    await backgroundWindow();

    const { result, events } = await run();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DONE");

    const summaryAt = requests.findIndex(isSummaryRequest);
    expect(summaryAt).toBeGreaterThan(0);
    const summaryRequest = requests[summaryAt];
    const before = requests[summaryAt - 1];

    // Made while c.log was read: the request that read b.log, which the
    // provider reads from its cache, then the instruction. Both logs the
    // model had read are folded; the step reading c.log still ran, so it
    // stays out.
    const folded = summaryRequest.slice(0, -1);
    expect(folded).toEqual(before.slice(0, folded.length));
    expect(text(folded)).toContain("A_LOG_START");
    expect(text(folded)).toContain("B_LOG_START");
    expect(text(folded)).not.toContain("C_LOG_START");

    // Committed (ready or not depends on the runner's speed; the unit tests
    // pin that): the system prompt, the checkpoint, and the step since the
    // cut verbatim, with what its tool added
    const after = requests.find(
      (m) => !isSummaryRequest(m) && text(m).includes("[Checkpoint]"),
    )!;
    expect(after[1].role).toBe("user");
    expect(String(after[1].content)).toContain("[Checkpoint]");
    expect(String(after[1].content)).toContain("CHECKPOINT_SUMMARY");
    expect(String(after[1].content)).toContain("Read a.log, b.log and c.log");
    const kept = after.slice(2);
    expect(kept.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(text(kept)).toContain("C_LOG_START");
    expect(text(after)).not.toContain("A_LOG_START");
    expect(text(after)).not.toContain("B_LOG_START");
    // No "continue from the summary" turn: the model goes on from the tail
    expect(text(after)).not.toContain("Continue from where");

    const compaction = events.find(
      (e) => e.name === "context.compaction" && e.attrs.outcome === "compacted",
    );
    expect(compaction.attrs).toMatchObject({
      mode: "checkpoint",
      trigger: "prepared",
      foldedMessages: expect.any(Number),
      keptMessages: expect.any(Number),
    });
    const summaryCalls = events.filter(
      (e) => e.name === "llm.request" && e.attrs.purpose === "summary",
    );
    expect(summaryCalls).toHaveLength(1);
    // The background call and the commit name the same preparation
    expect(summaryCalls[0].attrs.preparation).toBe(
      compaction.attrs.preparation,
    );
    expect(compaction.attrs.preparation).toEqual(expect.any(String));

    // The session transcript holds each folded message once and the
    // checkpoint in their place
    const sessionsDir = path.join(context.testDir, ".continue", "sessions");
    const [journal] = (await fs.readdir(sessionsDir)).filter((name) =>
      name.endsWith(".jsonl"),
    );
    const lines = (await fs.readFile(path.join(sessionsDir, journal!), "utf-8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const fold = lines.find((line) => line.t === "fold");
    expect(fold.checkpoint.item.summary).toBe(SUMMARY);
    const puts = (marker: string) =>
      lines.filter(
        (line) =>
          line.t === "put" && JSON.stringify(line.item).includes(marker),
      );
    // Folded (recall reads it back) and kept, each written once
    expect(puts("A_LOG_START")).toHaveLength(1);
    expect(puts("C_LOG_START")).toHaveLength(1);
  }, 70000);

  // A headless run that ends while its summary is still being made cancels
  // the call, which the provider may already bill: its record must be
  // written before cn exits
  it.each([
    ["before its first token", false],
    ["after its first token", true],
  ])(
    "records a preparation's summary call that the run's end cancels %s",
    async (_when, started) => {
      await fs.writeFile(path.join(context.testDir, "d.log"), "D_LOG\n");
      const held: http.ServerResponse[] = [];
      mockServer = await setupMockLLMTest(context, {
        customHandler: (req, res) => {
          let body = "";
          req.on("data", (data) => (body += data));
          req.on("end", () => {
            const { messages } = JSON.parse(body) as { messages: Message[] };
            requests.push(messages);
            if (isSummaryRequest(messages)) {
              // Never finishes: the run ends first
              held.push(res);
              if (started) {
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(
                  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "## Goal" } }] })}\n\n`,
                );
              }
              return;
            }
            const reads = messages.filter((m) => m.role === "tool").length;
            // Past prepareAt (44,800) after b.log, under the threshold after
            // the small d.log: the run answers before the summary is done
            const promptTokens = [3_000, 27_000, 53_000, 53_100][reads];
            if (reads === 3) {
              sse(res, { content: "All logs read. DONE" }, promptTokens);
            } else {
              sse(
                res,
                readCall(reads + 1, `${"abd"[reads]}.log`),
                promptTokens,
              );
            }
          });
        },
      });
      await backgroundWindow();
      // A priced model: the stopped call must cost what its prompt cost
      await fs.appendFile(
        context.configPath,
        "    pricing:\n      input: 3\n      output: 15\n",
      );

      try {
        const { result, events } = await run(["--format", "json"]);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("DONE");
        expect(requests.filter(isSummaryRequest)).toHaveLength(1);
        const dropped = events.find(
          (e) =>
            e.name === "context.compaction" &&
            e.attrs.outcome === "prepared-unused",
        );
        expect(dropped.attrs.reason).toBe("run-ended");
        const calls = events.filter((e) => e.name === "llm.request");
        const stopped = calls.filter(
          (e) => e.attrs.preparation === dropped.attrs.preparation,
        );
        expect(stopped).toHaveLength(1);
        expect(stopped[0].attrs).toMatchObject({
          aborted: true,
          purpose: "summary",
          usage: { prompt_tokens: expect.any(Number) },
        });
        expect(stopped[0].attrs.usage.prompt_tokens).toBeGreaterThan(0);
        expect(stopped[0].attrs.costUsd).toBeGreaterThan(0);
        // The run's usage on stderr counts it with the conversation's calls
        const summary = JSON.parse(
          result.stderr
            .split("\n")
            .find((line: string) => line.startsWith('{"status"'))!,
        );
        const total = calls.reduce(
          (sum: number, e: { attrs: { costUsd: number } }) =>
            sum + e.attrs.costUsd,
          0,
        );
        expect(summary.usage.cost).toBeCloseTo(total, 6);
      } finally {
        for (const res of held) {
          res.destroy();
        }
      }
    },
    70000,
  );

  // The eval's task 5 at a small scale: every log the model reads is larger
  // than the room a fold keeps, so each fold can only free the log read
  // before. A fold that kept one used to end compaction for the whole run. In
  // the second window a log leaves less than the 6K kept for the answer: the
  // request was cut, and the checkpoint beside the next log found no room.
  it.each([
    { contextLength: 8_000, maxTokens: 1_000, lines: 1_500, room: "whole" },
    { contextLength: 16_000, maxTokens: 6_000, lines: 4_000, room: "smaller" },
  ])(
    "folds each large log once the model has read it, from the cached request, and cuts none ($contextLength tokens, $room answer room)",
    async ({ contextLength, maxTokens, lines, room }) => {
      for (const name of ["d", "e", "f"]) {
        await fs.writeFile(
          path.join(context.testDir, `${name}.log`),
          `${name.toUpperCase()}_LOG_START\n${` line ${name}`.repeat(lines)}\n`,
        );
      }
      let step = 0;
      const answerRooms: number[] = [];
      mockServer = await setupMockLLMTest(context, {
        customHandler: (req, res) => {
          let body = "";
          req.on("data", (data) => (body += data));
          req.on("end", () => {
            const sent = JSON.parse(body) as {
              messages: Message[];
              max_tokens: number;
            };
            const { messages } = sent;
            requests.push(messages);
            // No prompt count: cn has no anchor and counts by its estimate,
            // so this is about the folds, not the provider's count
            const promptTokens = 0;
            if (isSummaryRequest(messages)) {
              sse(res, { content: SUMMARY }, promptTokens);
              return;
            }
            answerRooms.push(sent.max_tokens);
            // Folds take the earlier calls out of the request: count steps
            const read = step++;
            if (read === 3) {
              sse(res, { content: "All three logs read. DONE" }, promptTokens);
            } else {
              sse(res, readCall(read + 1, `${"def"[read]}.log`), promptTokens);
            }
          });
        },
      });
      await smallWindow(contextLength, maxTokens);

      const { result, events } = await run();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("DONE");
      const compactions = events.filter((e) => e.name === "context.compaction");
      // One fold per log the model went past, and nothing else but the checks
      // that found only the newest log to fold
      const outcomes = compactions.map((e) => e.attrs.outcome);
      expect(outcomes.filter((o) => o === "compacted")).toHaveLength(2);
      expect(outcomes).not.toContain("failed");
      expect(outcomes).not.toContain("prepared-unused");
      const blocked = compactions.filter((e) => e.attrs.outcome === "blocked");
      expect(blocked.every((e) => e.attrs.reason === "no-progress")).toBe(true);
      // Each summary extends the request the model just answered, so the
      // provider reads the log from its cache
      requests.forEach((messages, i) => {
        if (isSummaryRequest(messages)) {
          expect(messages.slice(0, -1)).toEqual(requests[i - 1]);
        }
      });
      expect(requests.filter(isSummaryRequest)).toHaveLength(2);
      // No request was cut to fit the window: the answer's room was
      const conversation = requests.filter((m) => !isSummaryRequest(m));
      for (const messages of conversation) {
        expect(text(messages)).not.toContain(
          "characters of tool output truncated",
        );
        expect(text(messages)).not.toContain(
          "left out to fit the context window",
        );
      }
      expect(Math.min(...answerRooms) < maxTokens).toBe(room === "smaller");
      expect(Math.min(...answerRooms)).toBeGreaterThanOrEqual(maxTokens / 2);
      // The last request: the newest log verbatim, the older ones folded
      const last = conversation.at(-1)!;
      expect(text(last)).toContain("F_LOG_START");
      expect(text(last)).not.toContain("D_LOG_START");
      expect(text(last)).not.toContain("E_LOG_START");
    },
    70000,
  );

  it("replaces the whole conversation with one summary when NEXTCLI_COMPACTION is legacy", async () => {
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req, res) => {
        let body = "";
        req.on("data", (data) => (body += data));
        req.on("end", () => {
          const { messages } = JSON.parse(body) as { messages: Message[] };
          requests.push(messages);
          const reads = messages.filter((m) => m.role === "tool").length;
          if (/concise summary/.test(String(messages.at(-1)?.content))) {
            sse(res, { content: "LEGACY_SUMMARY" }, 0);
          } else if (text(messages).includes("LEGACY_SUMMARY")) {
            sse(res, { content: "All logs read. DONE" }, 0);
          } else {
            sse(res, readCall(reads + 1, `${"abc"[reads]}.log`), 0);
          }
        });
      },
    });
    await smallWindow();

    const { result, events } = await run([], { NEXTCLI_COMPACTION: "legacy" });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DONE");
    const compactions = events.filter((e) => e.name === "context.compaction");
    expect(compactions.map((e) => [e.attrs.mode, e.attrs.outcome])).toEqual([
      ["legacy", "compacted"],
    ]);
    // Nothing is kept as it was beside the summary
    expect(text(requests.at(-1)!)).not.toContain("_LOG_START");
  }, 70000);

  it("folds a large last answer once the next message of a resumed headless run is sent", async () => {
    let step = 0;
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req, res) => {
        let body = "";
        req.on("data", (data) => (body += data));
        req.on("end", () => {
          const { messages } = JSON.parse(body) as { messages: Message[] };
          requests.push(messages);
          const promptTokens = Math.ceil(body.length / 3.5);
          if (isSummaryRequest(messages)) {
            sse(res, { content: SUMMARY }, promptTokens);
            return;
          }
          step++;
          if (step === 1) {
            sse(
              res,
              { content: `REPORT_START\n${" line r".repeat(2_100)}` },
              promptTokens,
            );
          } else if (step === 2) {
            sse(res, readCall(1, "a.log"), promptTokens);
          } else {
            sse(res, { content: "Short answer. DONE" }, promptTokens);
          }
        });
      },
    });
    await smallWindow();
    const traceDir = path.join(context.testDir, "traces");
    const send = (args: string[]) =>
      runCLI(context, {
        args: ["-p", "--auto", "--config", context.configPath, ...args],
        timeout: 60000,
        env: {
          NEXTCLI_TRACE: "basic",
          NEXTCLI_TRACE_DIR: traceDir,
        },
      });

    expect((await send(["Write the report"])).exitCode).toBe(0);
    await fs.rm(traceDir, { recursive: true, force: true });
    const second = await send(["--resume", "And the next step?"]);

    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain("DONE");
    // The answer was the newest message: the next one makes it foldable.
    // That request lands past waitAt, so it goes out with the checkpoint.
    const summary = requests.find(isSummaryRequest)!;
    expect(text(summary)).toContain("REPORT_START");
    expect(text(summary)).not.toContain("And the next step?");
    const last = requests.filter((m) => !isSummaryRequest(m)).at(-1)!;
    expect(text(last)).toContain("[Checkpoint]");
    expect(text(last)).not.toContain("REPORT_START");
    expect(text(last)).toContain("And the next step?");
    expect(text(last)).toContain("A_LOG_START");
    // The check before the message counted it: never blocked with nothing
    // to fold
    const traced = (await fs.readdir(traceDir)).filter((name) =>
      name.endsWith(".jsonl"),
    );
    const lines = (
      await Promise.all(
        traced.map((name) => fs.readFile(path.join(traceDir, name), "utf-8")),
      )
    )
      .join("\n")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(
      lines.filter(
        (e) => e.name === "context.compaction" && e.attrs.outcome === "blocked",
      ),
    ).toEqual([]);
  }, 70000);

  // Bodies as each provider sends them. DashScope's code is the one it uses
  // for every bad parameter, so only the message says it is an overflow
  const overflowBodies: [string, object][] = [
    [
      "OpenAI",
      {
        message:
          "This model's maximum context length is 8000 tokens. Please reduce the length of the messages.",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    ],
    [
      "DashScope",
      {
        message:
          "<400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 8000]",
        type: "invalid_request_error",
        code: "invalid_parameter_error",
      },
    ],
  ];

  it.each(overflowBodies)(
    "compacts and sends again once when %s rejects a request as too long",
    async (_provider, overflow) => {
      let rejected = false;
      mockServer = await setupMockLLMTest(context, {
        customHandler: (req, res) => {
          let body = "";
          req.on("data", (data) => (body += data));
          req.on("end", () => {
            const { messages } = JSON.parse(body) as { messages: Message[] };
            requests.push(messages);
            if (isSummaryRequest(messages)) {
              sse(res, { content: SUMMARY }, 2_000);
              return;
            }
            const reads = messages.filter((m) => m.role === "tool").length;
            // After two reads the provider counts more than the window holds,
            // though cn's estimate still fits
            if (reads === 2 && !rejected) {
              rejected = true;
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: overflow }));
              return;
            }
            if (reads >= 2) {
              sse(res, { content: "Both logs read. DONE" }, 3_000);
            } else {
              sse(res, readCall(reads + 1, `${"ab"[reads]}.log`), 1_000);
            }
          });
        },
      });
      await smallWindow();

      const { result } = await run();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("DONE");
      const summaryAt = requests.findIndex(isSummaryRequest);
      expect(summaryAt).toBeGreaterThan(0);
      // The request sent again after the summary starts with the checkpoint
      const resent = requests[summaryAt + 1];
      expect(String(resent[1].content)).toContain("[Checkpoint]");
      expect(requests.filter(isSummaryRequest)).toHaveLength(1);
    },
    70000,
  );

  // A 400 that mentions "context" but isn't about length: the OpenAI SDK keeps
  // the type invalid_request_error beside the message, not in it
  it("doesn't compact on a schema error that mentions context", async () => {
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req, res) => {
        let body = "";
        req.on("data", (data) => (body += data));
        req.on("end", () => {
          const { messages } = JSON.parse(body) as { messages: Message[] };
          requests.push(messages);
          if (isSummaryRequest(messages)) {
            sse(res, { content: SUMMARY }, 2_000);
            return;
          }
          const reads = messages.filter((m) => m.role === "tool").length;
          if (reads === 2) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  message:
                    "Invalid schema for response_format 'ModelComparisonResponse': In context=('properties', 'v1_approach'), 'additionalProperties' is required to be supplied and to be false.",
                  type: "invalid_request_error",
                  param: "response_format",
                  code: null,
                },
              }),
            );
            return;
          }
          sse(res, readCall(reads + 1, `${"ab"[reads]}.log`), 1_000);
        });
      },
    });
    await smallWindow();

    const { result } = await run();

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Invalid schema");
    expect(requests.filter(isSummaryRequest)).toHaveLength(0);
  }, 70000);
});
