import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import {
  FAILURE_COOLDOWN_CALLS,
  onFailed,
  summaryBudget,
  summaryOutputCap,
} from "@nextcli/context";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getSessionUsage, trackSessionUsage } from "../session.js";
import {
  AgentLoopBudget,
  configureAgentLoopLimits,
  resetAgentLoopLimits,
} from "../stream/agentLoopLimits.js";
import { handleAutoCompaction } from "../stream/streamChatResponse.autoCompaction.js";
import { estimateFinalAnswerCost } from "../stream/streamChatResponse.helpers.js";
import { thinkingBudgetOf } from "../stream/streamChatResponse.types.js";
import { exitTool } from "../tools/exit.js";
import { resetAbortRegistryForTests } from "../util/abortRegistry.js";
import { gracefulExit } from "../util/exit.js";
import { logger } from "../util/logger.js";
import { postAgentMetadata } from "../util/metadata.js";
import { countTotalInputTokens } from "../util/tokenizer.js";

import { resetCompactionMode } from "./mode.js";
import {
  allowsPreparation,
  DropReason,
  keepPreparationsAcrossTurns,
  maybePrepare,
  resetPreparationLifetime,
  startCheckpointLoop,
} from "./preparation.js";
import {
  type CheckpointState,
  clearSessionCheckpointState,
  createCheckpointState,
  policyFor,
  recordAnchor,
  sessionCheckpointState,
} from "./state.js";

const trace = vi.hoisted(() => ({
  events: [] as { name: string; attrs: Record<string, unknown> }[],
  /** The llm.request records */
  calls: [] as Record<string, unknown>[],
}));

vi.mock("../trace/trace.js", () => ({
  traceEnabled: () => true,
  withTraceChain: (loop: unknown) => loop,
  currentTraceChain: () => ({}),
  traceEvent: (name: string, attrs: Record<string, unknown>) => {
    if (name === "context.compaction") {
      trace.events.push({ name, attrs });
    } else if (name === "llm.request") {
      trace.calls.push(attrs);
    }
  },
}));

vi.mock("../services/index.js", () => ({
  services: {
    mcp: { getState: vi.fn(() => ({ tools: [] })) },
    systemMessage: {
      getSystemMessage: vi.fn(() => Promise.resolve("System prompt")),
    },
    toolPermissions: {
      getState: vi.fn(() => ({ currentMode: "enabled" })),
      isHeadless: vi.fn(() => true),
    },
    chatHistory: { isReady: vi.fn(() => false) },
  },
}));

vi.mock("../stream/handleToolCalls.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../stream/handleToolCalls.js")>()),
  getRequestTools: vi.fn(async () => []),
}));

vi.mock("../session.js", () => {
  const trackSessionUsage = vi.fn();
  return {
    updateSessionHistory: vi.fn(),
    trackSessionUsage,
    // The cost of the calls tracked so far
    getSessionUsage: vi.fn(() => ({
      promptTokens: 0,
      completionTokens: 0,
      totalCost: trackSessionUsage.mock.calls.reduce(
        (sum: number, [cost]: number[]) => sum + cost,
        0,
      ),
    })),
  };
});

// The Exit tool posts the final usage as an agent's metadata
vi.mock("../util/metadata.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../util/metadata.js")>()),
  getAgentIdFromArgs: () => "agent-1",
  postAgentMetadata: vi.fn(async () => {}),
}));

vi.mock("../util/git.js", () => ({
  getGitDiffSnapshot: vi.fn(async () => ({ diff: "", repoFound: false })),
}));

vi.mock("../util/logger.js", () => ({
  logger: {
    trace: vi.fn(),
    verbose: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    isLevelEnabled: vi.fn(() => false),
  },
}));

const user = (content: string): ChatHistoryItem => ({
  message: { role: "user", content },
  contextItems: [],
});
const assistant = (content: string): ChatHistoryItem => ({
  message: { role: "assistant", content },
  contextItems: [],
});
const words = (word: string, n: number) => ` ${word}`.repeat(n);
/** A Checklist call that ran, with its output on the item (cn) */
const checklistStep = (checklist: string): ChatHistoryItem => {
  const toolCall = {
    id: "call-checklist",
    type: "function",
    function: { name: "Checklist", arguments: JSON.stringify({ checklist }) },
  };
  return {
    message: { role: "assistant", content: "", toolCalls: [toolCall] },
    contextItems: [],
    toolCallStates: [
      {
        toolCallId: toolCall.id,
        toolCall,
        status: "done",
        parsedArgs: { checklist },
        output: [{ name: "Checklist", description: "", content: "ok" }],
      },
    ],
  } as unknown as ChatHistoryItem;
};

/** A Read that ran, its output on the item, or one whose tools run now (cn) */
const readStep = (output: string, status = "done"): ChatHistoryItem => {
  const toolCall = {
    id: `call-read-${status}`,
    type: "function",
    function: { name: "Read", arguments: '{"filepath":"app.log"}' },
  };
  return {
    message: { role: "assistant", content: "", toolCalls: [toolCall] },
    contextItems: [],
    toolCallStates: [
      {
        toolCallId: toolCall.id,
        toolCall,
        status,
        parsedArgs: { filepath: "app.log" },
        ...(status === "done" && {
          output: [{ name: "Read", description: "", content: output }],
        }),
      },
    ],
  } as unknown as ChatHistoryItem;
};

// threshold 63,000 and prepareAt 44,100; tail 12,600: just large enough a
// window to prepare summaries beside the run's calls
const model = {
  name: "wide",
  provider: "openai",
  model: "gpt-4o",
  defaultCompletionOptions: { contextLength: 80_000, maxTokens: 2_000 },
} as ModelConfig;
const shape = { model, systemMessage: "System prompt", tools: [] };

const chunk = (content: string): ChatCompletionChunk => ({
  id: "1",
  object: "chat.completion.chunk",
  created: 0,
  model: "gpt-4o",
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});

const SUMMARY = "## Goal\nFix the TASK_MARKER bug. PREPARED_SUMMARY";

// The request the agent just sent: its tool calls run next
const history = [
  user("Fix the TASK_MARKER bug"),
  assistant(words("reasoning", 26_000)),
  user("the NEXT_ASK"),
  assistant(words("done", 2_600)),
  user("go on"),
];
// What the tools added by the time the next check runs
const grown = [...history, assistant("NEW_STEP after the tools ran")];

/** The provider counted this many tokens for the request of `items` */
function measured(
  state: CheckpointState,
  items: ChatHistoryItem[],
  n: number,
  prefix: { systemMessage?: string } = {},
) {
  const request = { ...shape, ...prefix, chatHistory: items };
  const estimate = countTotalInputTokens(request);
  recordAnchor(state, { ...request, estimate, promptTokens: n });
}

function summaryProvider(answer = SUMMARY): BaseLlmApi {
  return {
    chatCompletionStream: vi.fn().mockImplementation(async function* () {
      yield chunk(answer);
    }),
  } as unknown as BaseLlmApi;
}

/** A summary call that only ends when it is aborted */
function stalledProvider(started = () => {}): BaseLlmApi {
  return {
    chatCompletionStream: vi.fn().mockImplementation(async function* (
      _body: unknown,
      signal: AbortSignal,
    ) {
      started();
      await new Promise((_, reject) => {
        const abort = () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (signal.aborted) {
          abort();
        }
        signal.addEventListener("abort", abort);
      });
    }),
  } as unknown as BaseLlmApi;
}

const calls = (llmApi: BaseLlmApi) =>
  vi.mocked(llmApi.chatCompletionStream).mock.calls.length;

const unused = () =>
  trace.events
    .filter((e) => e.attrs.outcome === "prepared-unused")
    .map((e) => e.attrs.reason);

describe("checkpoint preparation", () => {
  let state: CheckpointState;

  beforeEach(() => {
    process.env.NEXTCLI_COMPACTION = "checkpoint";
    resetCompactionMode();
    trace.events = [];
    trace.calls = [];
    state = createCheckpointState();
    vi.mocked(trackSessionUsage).mockClear();
  });

  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
    resetCompactionMode();
    resetPreparationLifetime();
    clearSessionCheckpointState();
    resetAgentLoopLimits();
  });

  const prepare = (llmApi: BaseLlmApi, extra = {}) =>
    maybePrepare({ ...shape, state, chatHistory: history, llmApi, ...extra });

  // Past waitAt (70,500): the request can't go out without a compaction
  const commit = (llmApi: BaseLlmApi, items = grown, extra = {}) => {
    measured(state, items, 74_400, extra);
    return handleAutoCompaction(items, model, llmApi, {
      isHeadless: true,
      ...shape,
      checkpoint: state,
      ...extra,
    });
  };

  it("summarizes past prepareAt while tools run, and commits at the threshold with no model call", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider();

    prepare(llmApi);
    expect(state.preparation).toBeDefined();
    await state.preparation!.result;

    // The summary request: the folded start of the request just sent, then
    // the instruction
    const body = vi.mocked(llmApi.chatCompletionStream).mock
      .calls[0][0] as unknown as {
      messages: { role: string; content: unknown }[];
    };
    expect(JSON.stringify(body.messages[1])).toContain("TASK_MARKER");
    expect(String(body.messages.at(-1)?.content)).toContain(
      "Write a checkpoint",
    );

    const result = await commit(llmApi);

    expect(calls(llmApi)).toBe(1);
    expect(result.wasCompacted).toBe(true);
    expect(String(result.chatHistory[0].message.content)).toContain(
      "PREPARED_SUMMARY",
    );
    // The tail since the cut, with what the tools added
    expect(result.chatHistory.at(-1)).toBe(grown.at(-1));
    // Started while the tools ran: the commit's request is the first since
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      trigger: "prepared",
      outcome: "compacted",
      ready: true,
      requestsWhilePreparing: 0,
    });
    // Only failures count toward the turn's limit
    expect(state.engine.turnFailures).toBe(0);
    expect(state.preparation).toBeUndefined();
  });

  it("folds the output the request just sent carried, and keeps the step whose tools run now", async () => {
    // The request just sent ended with a large output; the answer to it
    // called another tool, still running
    const sent = [
      user("Fix the TASK_MARKER bug"),
      assistant(words("plan", 200)),
      readStep(words("LOGLINE", 26_000)),
    ];
    const running = readStep("", "generated");
    measured(state, sent, 52_500);
    const llmApi = summaryProvider();

    maybePrepare({ ...shape, state, chatHistory: [...sent, running], llmApi });

    expect(state.preparation?.plan.tail).toEqual([running]);
    await state.preparation!.result;
    const body = vi.mocked(llmApi.chatCompletionStream).mock.calls[0][0];
    expect(JSON.stringify(body)).toContain("LOGLINE");

    // From the request alone, the newest output is all a fold could free
    const alone = createCheckpointState();
    measured(alone, sent, 52_500);
    maybePrepare({ ...shape, state: alone, chatHistory: sent, llmApi });
    expect(alone.preparation).toBeUndefined();
  });

  it("fits its summary request as the provider counts it, by the conversation's anchor", async () => {
    // About 13.6K tokens to fold: under what a summary request may hold by
    // cn's estimate, over it at half again
    const items = [
      user("Fix the TASK_MARKER bug"),
      assistant(words("reasoning", 29_500)),
      user("the NEXT_ASK"),
      assistant(words("done", 29_500)),
      user("go on"),
    ];
    const estimate = countTotalInputTokens({ ...shape, chatHistory: items });
    const prepared = async (promptTokens: number) => {
      const own = createCheckpointState();
      measured(own, items, promptTokens);
      maybePrepare({
        ...shape,
        state: own,
        chatHistory: items,
        llmApi: summaryProvider(),
      });
      return (await own.preparation!.result)!;
    };

    const whole = await prepared(estimate);
    const fitted = await prepared(Math.ceil(estimate * 1.5));

    expect(whole.removed + whole.shortened).toBe(0);
    expect(fitted.removed + fitted.shortened).toBeGreaterThan(0);
  });

  it("puts a Checklist written while it was prepared into the committed facts", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider();
    prepare(llmApi);
    await state.preparation!.result;

    const result = await commit(llmApi, [
      ...history,
      checklistStep("- [x] read\n- [ ] WRITTEN_SINCE"),
    ]);

    // Committed with no new call, its facts read from the tail it has now
    expect(calls(llmApi)).toBe(1);
    expect(String(result.chatHistory[0].message.content)).toContain(
      'Open checklist items: ["WRITTEN_SINCE"]',
    );
  });

  it.each([
    [
      "an edit inside what it summarizes",
      () => [
        history[0],
        assistant(`${words("reasoning", 26_000)} edited`),
        ...grown.slice(2),
      ],
      {},
    ],
    [
      "a new system prompt (a mode switch)",
      () => grown,
      { systemMessage: "Plan mode" },
    ],
  ])(
    "drops a summary gone stale after %s and compacts now instead",
    async (_, items, extra) => {
      measured(state, history, 52_500);
      const llmApi = summaryProvider();
      prepare(llmApi);
      await state.preparation!.result;

      const result = await commit(llmApi, items(), extra);

      expect(result.wasCompacted).toBe(true);
      // The synchronous summary call
      expect(calls(llmApi)).toBe(2);
      expect(unused()).toEqual([DropReason.Stale]);
      expect(trace.events.at(-1)?.attrs).toMatchObject({ trigger: "auto" });
    },
  );

  it("starts again from the new history once the one it has went stale", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider();
    prepare(llmApi);
    const first = state.preparation!;
    await first.result;

    // An undo or edit, still short of the threshold
    const edited = [
      history[0],
      assistant(words("revised", 26_000)),
      ...history.slice(2),
    ];
    measured(state, edited, 52_500);
    prepare(llmApi, { chatHistory: edited });

    expect(unused()).toEqual([DropReason.Stale]);
    expect(state.preparation).toBeDefined();
    expect(state.preparation).not.toBe(first);
    await state.preparation!.result;
    expect(calls(llmApi)).toBe(2);
  });

  it("doesn't wait for a stale one still running at the threshold", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider();
    let started = () => {};
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    vi.mocked(llmApi.chatCompletionStream).mockImplementationOnce(
      stalledProvider(started).chatCompletionStream,
    );
    prepare(llmApi);
    await inFlight;

    const result = await commit(llmApi, [
      history[0],
      assistant(`${words("reasoning", 26_000)} edited`),
      ...grown.slice(2),
    ]);

    expect(result.wasCompacted).toBe(true);
    expect(unused()).toEqual([DropReason.Stale]);
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      trigger: "auto",
      outcome: "compacted",
    });
  });

  it("sends the request without waiting for a summary still running while it fits under waitAt", async () => {
    measured(state, history, 52_500);
    let started = () => {};
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    const llmApi = stalledProvider(started);
    prepare(llmApi);
    await inFlight;
    const running = state.preparation;

    // Past the threshold (63,000), under waitAt (70,500)
    measured(state, grown, 65_600);
    const result = await handleAutoCompaction(grown, model, llmApi, {
      isHeadless: true,
      ...shape,
      checkpoint: state,
    });

    expect(result).toMatchObject({ wasCompacted: false, chatHistory: grown });
    expect(state.preparation).toBe(running);
    expect(calls(llmApi)).toBe(1);
    expect(trace.events.some((e) => e.name === "context.compaction")).toBe(
      false,
    );
    running!.cancel();
  });

  it("compacts now when the prepared checkpoint doesn't fit, without counting a failed compaction", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider();
    // A provider that ignored the summary's output cap
    vi.mocked(llmApi.chatCompletionStream).mockImplementationOnce(
      async function* () {
        yield chunk(words("long", 85_000));
      } as never,
    );
    prepare(llmApi);
    await state.preparation!.result;
    vi.mocked(logger.error).mockClear();

    const result = await commit(llmApi);

    expect(result.wasCompacted).toBe(true);
    expect(unused()).toEqual([DropReason.TooBig]);
    expect(trace.events.map((e) => e.attrs.outcome)).not.toContain("failed");
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      trigger: "auto",
      outcome: "compacted",
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("commits the prepared summary though the output read since fills the window", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider();
    prepare(llmApi);
    await state.preparation!.result;
    // 1.83 provider tokens for each of cn's: larger than the window
    const log = readStep(`NEW_LOG${words("line", 60_000)}`);

    const result = await handleAutoCompaction(
      [...history, log],
      model,
      llmApi,
      { isHeadless: true, ...shape, checkpoint: state },
    );

    expect(result.wasCompacted).toBe(true);
    expect(result.chatHistory.at(-1)).toBe(log);
    // Committed as prepared: not dropped, made again or counted as a failure
    expect(calls(llmApi)).toBe(1);
    expect(unused()).toEqual([]);
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      trigger: "prepared",
      outcome: "compacted",
    });
    expect(state.engine).toMatchObject({ turnFailures: 0, cooldown: 0 });
  });

  it("on a small window, starts none while tools run, and one between messages", () => {
    keepPreparationsAcrossTurns();
    clearSessionCheckpointState();
    state = sessionCheckpointState();
    // threshold 14,400, prepareAt 10,080, waitAt 16,200
    const small = {
      ...model,
      defaultCompletionOptions: { contextLength: 20_000, maxTokens: 2_000 },
    } as ModelConfig;
    const sent = [
      user("Fix the TASK_MARKER bug"),
      assistant(words("reasoning", 10_000)),
      user("the NEXT_ASK"),
    ];
    const request = {
      ...shape,
      model: small,
      chatHistory: sent,
      llmApi: stalledProvider(),
    };
    const estimate = countTotalInputTokens(request);
    recordAnchor(state, { ...request, estimate, promptTokens: 15_000 });
    const loop = startCheckpointLoop({
      mainSession: true,
      isCompacting: false,
      signal: new AbortController().signal,
      budget: undefined as unknown as AgentLoopBudget,
    });

    loop.responded(request, 1)?.([...sent, readStep("", "calling")]);
    expect(state.preparation).toBeUndefined();

    loop.responded(request, 0);
    void loop.end();
    expect(state.preparation).toBeDefined();
  });

  it("stops with Escape, prices the stopped call for its run, and leaves the history alone", async () => {
    configureAgentLoopLimits({ maxCost: "100" });
    const budget = new AgentLoopBudget();
    measured(state, history, 52_500);
    const llmApi = stalledProvider();
    const turn = new AbortController();

    prepare(llmApi, { signal: turn.signal, budget });
    const running = state.preparation!.result;
    turn.abort();
    await running;

    expect(state.preparation).toBeUndefined();
    expect(unused()).toEqual([DropReason.Cancelled]);
    expect(budget.costLeft()).toBeLessThan(100);
    // Priced from the request's estimate, never $0
    expect(vi.mocked(trackSessionUsage).mock.calls.at(-1)?.[0]).toBeGreaterThan(
      0,
    );
  });

  it("holds its own size against the run's limits while it is open", async () => {
    configureAgentLoopLimits({ maxCost: "100", maxSessionTokens: "175000" });
    const budget = new AgentLoopBudget();
    // Far smaller than the summary's call will be
    await budget.measure(async (record) => record({ tokens: 100, cost: 0 }));
    measured(state, history, 52_500);
    const turn = new AbortController();
    const started = Promise.withResolvers<void>();
    const another = { tokens: 78_000, cost: 0 };
    expect(budget.allowsBackgroundCall(another)).toBe(true);

    prepare(stalledProvider(started.resolve), { signal: turn.signal, budget });
    const running = state.preparation!.result;
    await started.promise;

    // The 26,000 tokens it folds, at least
    expect(budget.costLeft()).toBeLessThan(
      100 - estimateFinalAnswerCost(model, 26_000, 0),
    );
    expect(budget.allowsBackgroundCall(another)).toBe(false);
    turn.abort();
    await running;
  });

  it("charges a failed summary call once when Escape stops the wait before its retry", async () => {
    configureAgentLoopLimits({ maxCost: "100" });
    const budget = new AgentLoopBudget();
    measured(state, history, 52_500);
    const turn = new AbortController();
    const llmApi = {
      chatCompletionStream: vi.fn().mockImplementation(async function* () {
        yield chunk("## Goal");
        // The retry loop starts its wait before the event loop turns
        setImmediate(() => turn.abort());
        throw Object.assign(new Error("Bad gateway"), { status: 502 });
      }),
    } as unknown as BaseLlmApi;

    prepare(llmApi, { signal: turn.signal, budget });
    await state.preparation!.result;

    expect(calls(llmApi)).toBe(1);
    expect(trace.calls).toEqual([
      expect.objectContaining({ discarded: true, status: 502 }),
    ]);
    expect(trace.calls[0].aborted).toBeUndefined();
    expect(budget.costLeft()).toBeCloseTo(
      100 - (trace.calls[0].costUsd as number),
      9,
    );
  });

  it("doesn't start when the run's limits leave no room for it, nor below prepareAt", () => {
    const llmApi = summaryProvider();
    measured(state, history, 52_500);
    prepare(llmApi, {
      budget: {
        allowsBackgroundCall: () => false,
      } as unknown as AgentLoopBudget,
    });
    expect(state.preparation).toBeUndefined();

    measured(state, history, 39_400);
    prepare(llmApi);
    expect(state.preparation).toBeUndefined();
    expect(calls(llmApi)).toBe(0);
  });

  it("counts the thinking budget a Claude summary keeps toward the run's limits", () => {
    const claude = {
      name: "claude",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      defaultCompletionOptions: {
        contextLength: 64_000,
        maxTokens: 16_384,
        reasoningEffort: "medium",
      },
    } as ModelConfig;
    const allowsBackgroundCall = vi.fn(() => true);

    allowsPreparation(claude, 30_000, {
      allowsBackgroundCall,
    } as unknown as AgentLoopBudget);

    // Medium effort gives 8,192 on top of the summary's own cap
    expect(thinkingBudgetOf(claude)).toBe(8_192);
    expect(allowsBackgroundCall).toHaveBeenCalledWith(
      expect.objectContaining({
        tokens:
          30_000 + summaryOutputCap(summaryBudget(policyFor(claude)), 8_192),
      }),
    );
  });

  it("runs one at a time", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider();
    prepare(llmApi);
    const first = state.preparation;
    prepare(llmApi);
    await first!.result;

    expect(state.preparation).toBe(first);
    expect(calls(llmApi)).toBe(1);
  });

  it("asks again for a summary it can't use without spending a turn of the run", async () => {
    configureAgentLoopLimits({ maxTurns: "3" });
    const budget = new AgentLoopBudget();
    budget.nextTurn();
    measured(state, history, 52_500);
    const llmApi = summaryProvider();
    // An empty answer: asked again without tools
    vi.mocked(llmApi.chatCompletionStream).mockImplementationOnce(
      async function* () {
        yield chunk("");
      } as never,
    );

    prepare(llmApi, { budget });
    await state.preparation!.result;

    expect(calls(llmApi)).toBe(2);
    expect(state.preparation?.ready).toBe(true);
    // Turn 2 of 3: not yet the run's last
    expect(budget.nextTurn()).toBeUndefined();
  });

  it("tags a summary call the provider failed before answering with its preparation", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider();
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        throw Object.assign(new Error("Bad request"), { status: 400 });
      } as never,
    );
    prepare(llmApi);
    const { id } = state.preparation!;
    await state.preparation!.result;

    expect(trace.calls).toEqual([
      expect.objectContaining({
        purpose: "summary",
        preparation: id,
        error: expect.stringContaining("Bad request"),
      }),
    ]);
  });

  it("pauses after a summary that failed, as after a failed compaction", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider("");
    prepare(llmApi);
    await state.preparation!.result;

    expect(state.preparation).toBeUndefined();
    expect(state.engine.cooldown).toBe(FAILURE_COOLDOWN_CALLS);
    expect(unused()).toEqual([DropReason.Failed]);
  });

  it("leaves the turn to the pause when the summary it waits for fails", async () => {
    measured(state, history, 52_500);
    const llmApi = summaryProvider("");
    prepare(llmApi);

    // Over the threshold while it still runs: the commit waits, then decides
    // again without it
    const result = await commit(llmApi);

    expect(result.wasCompacted).toBe(false);
    // No compaction of its own: the decision after the failure is blocked
    expect(
      trace.events.some(
        (e) => e.attrs.trigger === "auto" && e.attrs.outcome !== "blocked",
      ),
    ).toBe(false);
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      outcome: "blocked",
      reason: "cooldown",
    });
    expect(state.engine.cooldown).toBe(FAILURE_COOLDOWN_CALLS);
  });

  describe("across a run's end", () => {
    const loopOf = (signal = new AbortController().signal) =>
      startCheckpointLoop({
        mainSession: true,
        isCompacting: false,
        signal,
        budget: undefined as unknown as AgentLoopBudget,
      });
    const run = (llmApi: BaseLlmApi) => {
      const loop = loopOf();
      loop.responded({ ...shape, chatHistory: history, llmApi }, 0);
      loop.end();
    };

    it("keeps one still running when the TUI ends the turn, and Escape in the next message stops it", async () => {
      keepPreparationsAcrossTurns();
      clearSessionCheckpointState();
      measured(sessionCheckpointState(), history, 52_500);
      const turn = new AbortController();
      const loop = loopOf(turn.signal);

      // Prepared while the tools ran; the final answer came before it
      loop.responded(
        { ...shape, chatHistory: history, llmApi: stalledProvider() },
        1,
      )?.(history);
      const preparation = sessionCheckpointState().preparation!;
      loop.end();
      // The TUI aborts a finished turn's controller
      turn.abort();

      expect(preparation.controller.signal.aborted).toBe(false);
      expect(sessionCheckpointState().preparation).toBe(preparation);

      const next = new AbortController();
      loopOf(next.signal);
      next.abort();
      await preparation.result;

      expect(sessionCheckpointState().preparation).toBeUndefined();
      expect(unused()).toEqual([DropReason.Cancelled]);
    });

    // As a fetch: the abort settles on a later turn of the event loop
    const abortableProvider = () =>
      ({
        chatCompletionStream: vi.fn().mockImplementation(async function* (
          _body: unknown,
          signal: AbortSignal,
        ) {
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () =>
              setImmediate(() =>
                reject(
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
                ),
              ),
            ),
          );
        }),
      }) as unknown as BaseLlmApi;

    /** The summary calls traced and the session's cost when cn exits */
    const atExit = async (exit: () => Promise<unknown>) => {
      const seen = {
        exited: false,
        calls: [] as Record<string, unknown>[],
        cost: 0,
      };
      const spy = vi.spyOn(process, "exit").mockImplementation((() => {
        seen.exited = true;
        seen.calls = [...trace.calls];
        seen.cost = getSessionUsage().totalCost;
      }) as never);
      try {
        await exit();
      } finally {
        spy.mockRestore();
        resetAbortRegistryForTests();
      }
      return seen;
    };

    /** The stopped call, priced and counted in the session's cost, only once */
    const expectRecorded = (
      seen: Awaited<ReturnType<typeof atExit>>,
      id: string,
    ) => {
      expect(seen.calls).toEqual([
        expect.objectContaining({ preparation: id, aborted: true }),
      ]);
      expect(seen.calls[0].costUsd).toBeGreaterThan(0);
      expect(seen.cost).toBeCloseTo(seen.calls[0].costUsd as number, 9);
    };

    it("records the summary call of one the TUI kept, which cn's exit stops, before it exits", async () => {
      keepPreparationsAcrossTurns();
      clearSessionCheckpointState();
      measured(sessionCheckpointState(), history, 52_500);
      const loop = loopOf();
      loop.responded(
        { ...shape, chatHistory: history, llmApi: abortableProvider() },
        1,
      )?.(history);
      const { id } = sessionCheckpointState().preparation!;
      await loop.end();

      expectRecorded(await atExit(() => gracefulExit(0)), id);
    });

    // Ctrl-C in cn -p after the answer: the run's end has already dropped it
    it("records the summary call a run's end still waits for when cn exits", async () => {
      measured(sessionCheckpointState(), history, 52_500);
      const loop = loopOf();
      loop.responded(
        { ...shape, chatHistory: history, llmApi: abortableProvider() },
        1,
      )?.(history);
      const { id } = sessionCheckpointState().preparation!;
      const ending = loop.end();

      expectRecorded(await atExit(() => gracefulExit(130)), id);
      await ending;
    });

    it("records a subagent's summary call that cn's exit stops", async () => {
      const subagent = startCheckpointLoop({
        mainSession: false,
        isCompacting: false,
        signal: new AbortController().signal,
        budget: undefined as unknown as AgentLoopBudget,
      });
      measured(subagent.state!, history, 52_500);
      subagent.responded(
        { ...shape, chatHistory: history, llmApi: abortableProvider() },
        1,
      )?.(history);
      const { id } = subagent.state!.preparation!;

      expectRecorded(await atExit(() => gracefulExit(0)), id);
    });

    it("exits after a short wait when the provider ignores the abort", async () => {
      keepPreparationsAcrossTurns();
      clearSessionCheckpointState();
      measured(sessionCheckpointState(), history, 52_500);
      let release = () => {};
      let reading = () => {};
      const sent = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const ignoresAbort = {
        chatCompletionStream: vi.fn().mockImplementation(async function* () {
          reading();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }),
      } as unknown as BaseLlmApi;
      const loop = loopOf();
      loop.responded(
        { ...shape, chatHistory: history, llmApi: ignoresAbort },
        1,
      )?.(history);
      const preparation = sessionCheckpointState().preparation!;
      await loop.end();
      // The summary request went out: a stop before it settles at once
      await sent;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      try {
        const seen = await atExit(async () => {
          const exiting = gracefulExit(0);
          await vi.advanceTimersByTimeAsync(2_000);
          await exiting;
        });

        expect(seen.exited).toBe(true);
      } finally {
        vi.useRealTimers();
        release();
        await preparation.result;
      }
    });

    it("posts the Exit tool's final usage with the summary call it stops", async () => {
      measured(sessionCheckpointState(), history, 52_500);
      const loop = loopOf();
      // The Exit tool runs in the step whose tools the summary is made beside
      loop.responded(
        { ...shape, chatHistory: history, llmApi: abortableProvider() },
        1,
      )?.(history);
      vi.mocked(postAgentMetadata).mockClear();

      const seen = await atExit(() => exitTool.run({}));

      expect(seen.exited).toBe(true);
      expect(vi.mocked(postAgentMetadata)).toHaveBeenCalledWith(
        "agent-1",
        expect.objectContaining({
          isComplete: true,
          // Posted to 6 decimals
          usage: expect.objectContaining({
            totalCost: expect.closeTo(seen.cost, 6),
          }),
        }),
      );
      expect(seen.cost).toBeGreaterThan(0);
    });

    it("prepares in the TUI for the next message, which commits it without a model call", async () => {
      keepPreparationsAcrossTurns();
      clearSessionCheckpointState();
      measured(sessionCheckpointState(), history, 52_500);
      const llmApi = summaryProvider();

      run(llmApi);
      await sessionCheckpointState().preparation!.result;
      // The next message, sent over the threshold
      measured(sessionCheckpointState(), grown, 65_600);
      const result = await handleAutoCompaction(grown, model, llmApi, {
        isHeadless: false,
        ...shape,
        followedBy: [user("the next message")],
        beginsTurn: true,
      });

      expect(result.wasCompacted).toBe(true);
      expect(calls(llmApi)).toBe(1);
    });

    it("starts none in the TUI after a call that failed", () => {
      keepPreparationsAcrossTurns();
      clearSessionCheckpointState();
      measured(sessionCheckpointState(), history, 52_500);
      const llmApi = summaryProvider();
      const loop = loopOf();
      // A compaction failed earlier in the turn: its pause keeps the tools'
      // step from preparing
      state = sessionCheckpointState();
      state.engine = onFailed(state.engine);
      loop.responded({ ...shape, chatHistory: history, llmApi }, 1)?.(history);
      expect(state.preparation).toBeUndefined();

      // The calls after it end the pause; the last one fails (a 5xx, a 429)
      for (let i = 0; i < FAILURE_COOLDOWN_CALLS; i++) {
        loop.nextCall();
      }
      loop.end();

      expect(state.preparation).toBeUndefined();
      expect(calls(llmApi)).toBe(0);
    });

    it("starts none in the TUI from a request a checkpoint replaced (a limit's final answer)", async () => {
      keepPreparationsAcrossTurns();
      clearSessionCheckpointState();
      state = sessionCheckpointState();
      const count = (items: ChatHistoryItem[]) =>
        countTotalInputTokens({ ...shape, chatHistory: items });
      // Past prepareAt by the estimate alone
      const long = [
        history[0],
        assistant(words("reasoning", 48_000)),
        ...history.slice(2),
      ];
      measured(state, long, count(long));
      const llmApi = summaryProvider();
      const loop = loopOf();
      loop.responded({ ...shape, chatHistory: long, llmApi }, 1)?.(long);
      await state.preparation!.result;
      const { chatHistory: after } = await commit(llmApi, [
        ...long,
        assistant("NEW_STEP"),
      ]);

      // The run's last call, at its limit, answered without tools
      measured(state, after, count(after));
      loop.end();

      expect(state.preparation).toBeUndefined();
      expect(calls(llmApi)).toBe(1);
    });

    it("drops it on /clear in the TUI, and at the end of a headless run", async () => {
      keepPreparationsAcrossTurns();
      clearSessionCheckpointState();
      measured(sessionCheckpointState(), history, 52_500);
      run(summaryProvider());
      clearSessionCheckpointState();
      expect(unused()).toEqual([DropReason.Cancelled]);

      resetPreparationLifetime();
      measured(sessionCheckpointState(), history, 52_500);
      const llmApi = summaryProvider();
      const loop = startCheckpointLoop({
        mainSession: true,
        isCompacting: false,
        signal: new AbortController().signal,
        budget: undefined as unknown as AgentLoopBudget,
      });
      // A response with tool calls: prepared while they run
      loop.responded({ ...shape, chatHistory: history, llmApi }, 1)?.(history);
      expect(sessionCheckpointState().preparation).toBeDefined();
      loop.end();

      expect(sessionCheckpointState().preparation).toBeUndefined();
      expect(unused()).toEqual([DropReason.Cancelled, DropReason.RunEnded]);
    });
  });
});
