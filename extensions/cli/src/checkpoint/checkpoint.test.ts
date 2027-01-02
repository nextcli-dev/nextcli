import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import {
  DecisionReason,
  FAILURE_COOLDOWN_CALLS,
  MAX_FAILED_COMPACTIONS_PER_TURN,
  MIN_SUMMARY_OUTPUT_CAP,
  onCall,
  onFailed,
  summaryBudget,
  summaryOutputCap,
  verbatimBudget,
} from "@nextcli/context";
import {
  anthropicRequestThinkingBudget,
  BaseLlmApi,
} from "@nextcli/openai-adapters";
import {
  formatSubagentResult,
  subagentReports,
  subagentsStillRunning,
  SubagentStatus,
} from "@nextcli/subagent";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { compactChatHistory, compactionDoneMessage } from "../compaction.js";
import {
  checkAgentLoopLimits,
  wrapUpMessage,
} from "../stream/agentLoopLimits.js";
import { handleAutoCompaction } from "../stream/streamChatResponse.autoCompaction.js";
import { thinkingBudgetOf } from "../stream/streamChatResponse.types.js";
import {
  COMPACTION_NEXT_PROMPT,
  EMPTY_ANSWER_PROMPT,
} from "../stream/turnContinuation.js";
import { countTotalInputTokens } from "../util/tokenizer.js";

import { planCheckpoint } from "./compact.js";
import {
  CompactionMode,
  parseCompactionMode,
  resetCompactionMode,
} from "./mode.js";
import {
  type CheckpointState,
  clearSessionCheckpointState,
  createCheckpointState,
  policyFor,
  recordAnchor,
  requestTokens,
  sessionCheckpointState,
  startCheckpointRun,
} from "./state.js";

const trace = vi.hoisted(() => ({
  events: [] as { name: string; attrs: Record<string, unknown> }[],
}));

vi.mock("../trace/trace.js", () => ({
  traceEnabled: () => true,
  withTraceChain: (loop: unknown) => loop,
  currentTraceChain: () => ({}),
  traceEvent: (name: string, attrs: Record<string, unknown>) => {
    if (name === "context.compaction") {
      trace.events.push({ name, attrs });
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

vi.mock("../session.js", () => ({
  updateSessionHistory: vi.fn(),
  trackSessionUsage: vi.fn(),
  getSessionUsage: vi.fn(() => ({
    promptTokens: 0,
    completionTokens: 0,
    totalCost: 0,
  })),
}));

vi.mock("../util/logger.js", () => ({
  logger: {
    trace: vi.fn(),
    verbose: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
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
let callIds = 0;
/** An assistant step whose tool ran, with its output on the item (cn) */
const step = (
  name: string,
  args: Record<string, unknown>,
  output: string,
  status = "done",
): ChatHistoryItem => {
  const id = `call-${name}-${++callIds}`;
  return {
    message: {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    contextItems: [],
    toolCallStates: [
      {
        toolCallId: id,
        toolCall: {
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
        status,
        parsedArgs: args,
        output: [{ name, description: "", content: output }],
      },
    ],
  } as unknown as ChatHistoryItem;
};

const words = (word: string, n: number) => ` ${word}`.repeat(n);

// threshold 14,400 (20,000 − 2,000 reserve − 3,600 buffer), tail 2,880,
// summary budget 1,440; its output cap's floor (4,000) is above the model's
// own 2,000, which stands
const model = {
  name: "small",
  provider: "openai",
  model: "gpt-4o",
  defaultCompletionOptions: { contextLength: 20_000, maxTokens: 2_000 },
} as ModelConfig;

const chunk = (content: string): ChatCompletionChunk => ({
  id: "1",
  object: "chat.completion.chunk",
  created: 0,
  model: "gpt-4o",
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});

type StreamBody = {
  messages: { role: string; content: unknown }[];
  max_tokens?: number;
};

/** What each request to the provider sent, as text per message */
function sent(llmApi: BaseLlmApi): StreamBody[] {
  return vi
    .mocked(llmApi.chatCompletionStream)
    .mock.calls.map(([body]) => body as unknown as StreamBody);
}
const text = (body: StreamBody) => JSON.stringify(body.messages);

describe("parseCompactionMode", () => {
  it("reads checkpoint and legacy, in any case, and takes anything else as checkpoint, the default", () => {
    expect(parseCompactionMode("checkpoint")).toBe(CompactionMode.Checkpoint);
    expect(parseCompactionMode(" Checkpoint ")).toBe(CompactionMode.Checkpoint);
    expect(parseCompactionMode("legacy")).toBe(CompactionMode.Legacy);
    expect(parseCompactionMode(" Legacy ")).toBe(CompactionMode.Legacy);
    expect(parseCompactionMode(undefined)).toBe(CompactionMode.Checkpoint);
    expect(parseCompactionMode("")).toBe(CompactionMode.Checkpoint);
    expect(parseCompactionMode("checkpoints")).toBe(CompactionMode.Checkpoint);
  });
});

describe("checkpoint compaction", () => {
  let llmApi: BaseLlmApi;
  let summary: string;
  const task = user("Fix the TASK_MARKER bug in src/a.ts");
  const edit = step(
    "Edit",
    { file_path: "src/a.ts", old_string: "a", new_string: "b" },
    words("edited", 3_000),
  );
  const earlyReply = assistant(words("reasoning", 3_000));
  const nextAsk = user("now the NEXT_ASK part");
  const lastReply = assistant(words("done", 400));
  const history = [task, edit, earlyReply, nextAsk, lastReply];

  beforeEach(() => {
    process.env.NEXTCLI_COMPACTION = "checkpoint";
    resetCompactionMode();
    trace.events = [];
    summary = "## Goal\nFix the bug";
    llmApi = {
      chatCompletionStream: vi.fn().mockImplementation(async function* () {
        yield chunk(summary);
      }),
    } as unknown as BaseLlmApi;
  });

  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
    resetCompactionMode();
  });

  it("summarizes the older messages and keeps the newest verbatim after a user checkpoint", async () => {
    const result = await compactChatHistory(history, model, llmApi, {
      checkpoint: createCheckpointState(),
    });

    const [checkpoint, ...tail] = result.compactedHistory;
    expect(tail).toEqual([nextAsk, lastReply]);
    // The same objects: the kept messages are not copied or changed
    expect(tail[0]).toBe(nextAsk);
    expect(checkpoint.message.role).toBe("user");
    expect(checkpoint.conversationSummary).toBe(summary);
    const content = checkpoint.message.content as string;
    expect(content).toContain("[Checkpoint] 3 earlier messages were folded");
    // The exact facts survive the summary
    expect(content).toContain("Fix the TASK_MARKER bug in src/a.ts");
    expect(content).toContain('"src/a.ts"');
    expect(content).toContain(summary);
    expect(result.checkpoint).toEqual({ foldedMessages: 3, keptMessages: 2 });
    expect(compactionDoneMessage(result, true)).toBe(
      "Checkpoint: 3 earlier messages summarized, the last 2 messages kept as they were.",
    );
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      mode: "checkpoint",
      outcome: "compacted",
      foldedMessages: 3,
      keptMessages: 2,
    });
  });

  it("asks for the summary with only the folded messages, the checkpoint instruction and a capped output", async () => {
    await compactChatHistory(history, model, llmApi, {
      checkpoint: createCheckpointState(),
    });

    const [request] = sent(llmApi);
    // The kept messages are not part of the summary request
    expect(text(request)).toContain("TASK_MARKER");
    expect(text(request)).not.toContain("NEXT_ASK");
    const last = request.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(String(last.content)).toContain("Write a checkpoint");
    // The summary budget (10% of the threshold) and a quarter is under the
    // cap's floor, which is above the model's own max_tokens: that stands
    expect(request.max_tokens).toBe(2_000);
  });

  it("caps a small window's summary at the floor, not at its budget and a quarter", async () => {
    // 48K with a 16,384 reserve: a budget of 1,662, and a quarter on top
    // would cut a summary at 2,078
    const wide = {
      ...model,
      defaultCompletionOptions: { contextLength: 48_000, maxTokens: 16_384 },
    } as ModelConfig;
    const long = [
      task,
      edit,
      assistant(words("reasoning", 12_000)),
      nextAsk,
      lastReply,
    ];

    await compactChatHistory(long, wide, llmApi, {
      checkpoint: createCheckpointState(),
    });

    const [request] = sent(llmApi);
    expect(String(request.messages.at(-1)!.content)).toContain(
      "Stay under about 1662 tokens",
    );
    expect(request.max_tokens).toBe(MIN_SUMMARY_OUTPUT_CAP);
  });

  // Vertex AI's adapter converts a Claude request as the Anthropic one does
  it.each(["anthropic", "vertexai"])(
    "keeps a Claude turn's thinking budget, from its effort, on top of the summary's cap (%s)",
    async (provider) => {
      // Claude 4.5 thinks with budget_tokens: medium effort gives 8,192
      const claude = {
        name: "claude",
        provider,
        model: "claude-sonnet-4-5",
        defaultCompletionOptions: {
          contextLength: 64_000,
          maxTokens: 16_384,
          reasoningEffort: "medium",
        },
      } as ModelConfig;
      const long = [
        task,
        edit,
        assistant(words("reasoning", 20_000)),
        nextAsk,
        lastReply,
      ];

      await compactChatHistory(long, claude, llmApi, {
        checkpoint: createCheckpointState(),
      });

      const [request] = sent(llmApi);
      const budget = thinkingBudgetOf(claude);
      expect(budget).toBe(8_192);
      // The adapter derives the turn's budget from the summary's own request,
      // and leaves the whole cap for the summary
      expect(
        anthropicRequestThinkingBudget(
          request as unknown as Parameters<
            typeof anthropicRequestThinkingBudget
          >[0],
        ),
      ).toBe(budget);
      expect(request.max_tokens! - budget).toBe(
        summaryOutputCap(summaryBudget(policyFor(claude))),
      );
    },
  );

  it("replaces an earlier checkpoint, carrying its facts, when it compacts again", async () => {
    const first = await compactChatHistory(history, model, llmApi, {
      checkpoint: createCheckpointState(),
    });
    summary = "## Goal\nFix the bug, second pass";
    const longer = [
      ...first.compactedHistory,
      assistant(words("more", 3_000)),
      user("the LAST_ASK"),
      assistant("ok"),
    ];

    const second = await compactChatHistory(longer, model, llmApi, {
      checkpoint: createCheckpointState(),
    });

    expect(String(sent(llmApi)[1].messages.at(-1)!.content)).toContain(
      "Write a new checkpoint that replaces it",
    );
    const content = second.compactedHistory[0].message.content as string;
    // The task came from the first checkpoint's facts, not a message
    expect(content).toContain("Fix the TASK_MARKER bug in src/a.ts");
    expect(content).toContain('"src/a.ts"');
    // The earlier checkpoint is replaced, not counted as a folded message
    expect(content).toContain("[Checkpoint] 3 earlier messages were folded");
    expect(
      second.compactedHistory.filter((i) => i.conversationSummary),
    ).toHaveLength(1);
  });

  it("carries the open checklist items and the user's later messages, never cn's own prompts", async () => {
    const longer = [
      task,
      step(
        "Checklist",
        { checklist: "- [x] read the code\n- [ ] OPEN_ITEM" },
        "Task list status: ...",
      ),
      user("also the MIDDLE_ASK"),
      user(COMPACTION_NEXT_PROMPT),
      user(EMPTY_ANSWER_PROMPT),
      user(
        subagentReports([
          formatSubagentResult({
            name: "reader",
            status: SubagentStatus.Completed,
            report: "SUBAGENT_REPORT",
          }),
        ]),
      ),
      user(
        subagentsStillRunning([
          { id: "subagent_1", name: "reader", task: "SUBAGENT_TASK" },
        ]),
      ),
      user(
        wrapUpMessage(
          checkAgentLoopLimits(
            { maxTurns: 5, maxIdenticalToolCalls: 2 },
            6,
            { tokens: 0, cost: 0 },
            undefined,
          )!,
        ),
      ),
      earlyReply,
      nextAsk,
      lastReply,
    ];

    const result = await compactChatHistory(longer, model, llmApi, {
      checkpoint: createCheckpointState(),
    });

    const content = result.compactedHistory[0].message.content as string;
    expect(content).toContain('Open checklist items: ["OPEN_ITEM"]');
    expect(content).toContain(
      'The user\'s later messages (oldest first, verbatim or cut to their first line): ["also the MIDDLE_ASK"]',
    );
    expect(content).not.toContain(COMPACTION_NEXT_PROMPT);
    expect(content).not.toContain(EMPTY_ANSWER_PROMPT);
    expect(content).not.toContain("limit of 5 model calls");
    expect(content).not.toContain("SUBAGENT_REPORT");
    expect(content).not.toContain("SUBAGENT_TASK");
  });

  it("takes the open items from a Checklist call still in the kept messages", async () => {
    const update = step(
      "Checklist",
      { checklist: "- [x] OLD_ITEM\n- [ ] NEW_ITEM" },
      "Task list status: ...",
    );
    const longer = [
      task,
      step(
        "Checklist",
        { checklist: "- [ ] OLD_ITEM" },
        "Task list status: ...",
      ),
      earlyReply,
      nextAsk,
      update,
      lastReply,
    ];

    const result = await compactChatHistory(longer, model, llmApi, {
      checkpoint: createCheckpointState(),
    });

    const [checkpoint, ...kept] = result.compactedHistory;
    // The newer call is kept as it was, and the facts agree with it
    expect(kept).toContain(update);
    expect(checkpoint.message.content).toContain(
      'Open checklist items: ["NEW_ITEM"]',
    );
  });

  it("keeps a long checklist and the user's long messages within 3% of the threshold at 64K", () => {
    const wide = {
      ...model,
      defaultCompletionOptions: { contextLength: 64_000, maxTokens: 16_384 },
    } as ModelConfig;
    const list = Array.from(
      { length: 40 },
      (_, i) => `- [ ] ${`ITEM_${i} `.padEnd(300, "x")}`,
    ).join("\n");
    const asks = Array.from({ length: 10 }, (_, i) =>
      user(`ask ${i} ${"y".repeat(2_000)}`),
    );

    const plan = planCheckpoint({
      chatHistory: [
        task,
        step("Checklist", { checklist: list }, "Task list status: ..."),
        ...asks,
        assistant(words("reasoning", 20_000)),
        nextAsk,
        lastReply,
      ],
      model: wide,
      state: createCheckpointState(),
      tools: [],
    })!;

    // 978 tokens, about 3,900 characters, the items up to half of them
    const budget = verbatimBudget(policyFor(wide));
    expect(budget).toBe(978);
    const { openItems = [], userMessages = [] } = plan.facts;
    expect(openItems[0]).toMatch(/^ITEM_0 x+$/);
    expect(openItems.join("").length).toBeLessThanOrEqual(budget * 2);
    expect(plan.facts.omittedOpenItems).toBe(40 - openItems.length);
    expect([...openItems, ...userMessages].join("").length).toBeLessThanOrEqual(
      budget * 4,
    );
  });

  it("never starts the kept messages with legacy's continue prompt", () => {
    const prompt = user(COMPACTION_NEXT_PROMPT);
    const plan = planCheckpoint({
      chatHistory: [task, earlyReply, prompt, lastReply, user("go on")],
      model,
      state: createCheckpointState(),
      tools: [],
    });

    expect(plan?.tail[0]).not.toBe(prompt);
    expect(plan?.folded).toContain(prompt);
  });

  it("plans the cut on what the request sends: a user's message after the history lets the last item be folded", async () => {
    const answered = [
      user("Fix the TASK_MARKER bug"),
      assistant(`REPORT_START${words("report", 3_000)}`),
    ];

    const result = await compactChatHistory(answered, model, llmApi, {
      checkpoint: createCheckpointState(),
      followedBy: [user("And the next step?")],
    });

    expect(result.checkpoint?.foldedMessages).toBe(2);
    expect(result.checkpoint?.keptMessages).toBe(0);
    expect(JSON.stringify(result.compactedHistory)).not.toContain(
      "REPORT_START",
    );
  });

  it("fits the summary request as the provider counts it, by the conversation's anchor", async () => {
    // About 13.8K tokens to fold: under the 18,100 a summary request may
    // hold by cn's estimate, over it at the provider's half again
    const steps = [
      user("Fix the TASK_MARKER bug"),
      step("Read", { path: "a" }, words("a", 6_800)),
      step("Read", { path: "b" }, words("b", 6_800)),
      user("the NEXT_ASK"),
      assistant("ok"),
    ];
    const anchored = createCheckpointState();
    anchored.anchor = {
      promptTokens: 1_500,
      estimate: 1_000,
      prefixKey: "",
      length: 0,
      key: "",
    };

    const whole = await compactChatHistory(steps, model, llmApi, {
      checkpoint: createCheckpointState(),
    });
    const fitted = await compactChatHistory(steps, model, llmApi, {
      checkpoint: anchored,
    });

    expect(whole.shortenedOutputs).toBe(0);
    expect(fitted.shortenedOutputs).toBeGreaterThan(0);
  });

  describe("an anchored summary sized for the request after it", () => {
    const anchored = () => {
      const state = createCheckpointState();
      state.anchor = {
        promptTokens: 1_500,
        estimate: 1_000,
        prefixKey: "",
        length: 0,
        key: "",
      };
      return state;
    };
    // The user's message after the history, so big that the room it leaves,
    // with half of the answer's 2,000 given up, sets the summary's max_tokens
    const followedBy = (tokens: number) => [
      user(`the NEXT_ASK${words("detail", tokens)}`),
    ];

    it("commits a summary written as long as its max_tokens allows", async () => {
      // The model writes to the cap it is sent
      vi.mocked(llmApi.chatCompletionStream).mockImplementation(
        async function* (body) {
          yield chunk(words("note", body.max_tokens ?? 0));
        },
      );

      const result = await compactChatHistory(history, model, llmApi, {
        checkpoint: anchored(),
        followedBy: followedBy(11_000),
      });

      const [request] = sent(llmApi);
      expect(request.max_tokens).toBeLessThan(1_500);
      expect(result.checkpoint?.foldedMessages).toBe(history.length);
    });

    it("refuses with sizes that add up to the window as cn's estimate counts it", async () => {
      const refusal = compactChatHistory(history, model, llmApi, {
        checkpoint: anchored(),
        followedBy: followedBy(11_700),
      });

      await expect(refusal).rejects.toThrow(
        "of the 20,000 tokens window (13,333 by cn's estimate: the provider counts this conversation 1.50× higher) for a summary",
      );
      const message = await refusal.then(
        () => "",
        (error: Error) => error.message,
      );
      // The system prompt, what follows, the checkpoint's facts and the
      // answer's room by cn's estimate, then the room left
      const parts = [
        ...message.matchAll(
          /\(([\d,]+) tokens(?:, ([\d,]+) by cn's estimate)?\)/g,
        ),
      ].map(([, size, estimate]) =>
        Number((estimate ?? size).replace(/,/g, "")),
      );
      expect(message).toContain("the checkpoint's facts (");
      expect(message).toContain(
        "the room kept for the answer (1,000 tokens, 666 by cn's estimate)",
      );
      const room = Number(
        /leave ([\d,]+) tokens/.exec(message)![1].replace(/,/g, ""),
      );
      expect(room).toBeGreaterThan(0);
      // Within the safety buffer, as cn's estimate counts it
      const total = parts.reduce((sum, n) => sum + n, room);
      expect(13_333 - total).toBeGreaterThanOrEqual(0);
      expect(13_333 - total).toBeLessThan(100);
      expect(sent(llmApi)).toHaveLength(0);
    });
  });

  it("summarizes everything, as legacy, when there is nothing older to fold", async () => {
    const legacySummary = {
      ...assistant("Earlier summary"),
      conversationSummary: "Earlier summary",
    };

    const result = await compactChatHistory(
      [legacySummary, user("Continue")],
      model,
      llmApi,
      { checkpoint: createCheckpointState() },
    );

    expect(result.compactedHistory).toHaveLength(1);
    expect(result.compactedHistory[0].message.role).toBe("assistant");
    expect(result.checkpoint).toBeUndefined();
  });

  it("leaves older tool outputs out and asks once more when the provider finds the summary request too long", async () => {
    let calls = 0;
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        calls++;
        if (calls === 1) {
          throw new Error(
            "This model's maximum context length is 20000 tokens",
          );
        }
        yield chunk(summary);
      },
    );
    const steps = [
      task,
      step("Read", { path: "a" }, `FIRST_OUTPUT${words("a", 1_500)}`),
      step("Read", { path: "b" }, `SECOND_OUTPUT${words("b", 1_500)}`),
      step("Read", { path: "c" }, `THIRD_OUTPUT${words("c", 1_500)}`),
      step("Read", { path: "d" }, `FOURTH_OUTPUT${words("d", 1_500)}`),
      user("the next ask"),
      assistant("ok"),
    ];

    const result = await compactChatHistory(steps, model, llmApi, {
      checkpoint: createCheckpointState(),
    });

    const [, retry] = sent(llmApi);
    expect(text(retry)).not.toContain("FIRST_OUTPUT");
    expect(text(retry)).toContain("output left out of this summary request");
    // The two newest folded outputs stay whole; the fourth is in the tail,
    // never part of the summary request
    expect(text(retry)).toContain("SECOND_OUTPUT");
    expect(text(retry)).toContain("THIRD_OUTPUT");
    expect(text(retry)).not.toContain("FOURTH_OUTPUT");
    expect(result.shortenedOutputs).toBeGreaterThan(0);
    expect(compactionDoneMessage(result)).toContain(
      "To fit the summary request",
    );
  });

  it("fails with the conversation unchanged when the provider rejects the request again", async () => {
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        throw new Error("This model's maximum context length is 20000 tokens");
      },
    );
    const steps = [
      task,
      step("Read", { path: "a" }, words("a", 1_500)),
      step("Read", { path: "b" }, words("b", 1_500)),
      step("Read", { path: "c" }, words("c", 1_500)),
      step("Read", { path: "d" }, words("d", 1_500)),
      user("the next ask"),
      assistant("ok"),
    ];
    const before = structuredClone(steps);

    await expect(
      compactChatHistory(steps, model, llmApi, {
        checkpoint: createCheckpointState(),
      }),
    ).rejects.toThrow("Context length exceeded");
    expect(sent(llmApi)).toHaveLength(2);
    expect(steps).toEqual(before);
    expect(trace.events.at(-1)?.attrs).toMatchObject({ outcome: "failed" });
  });
});

describe("the checkpoint trigger", () => {
  let llmApi: BaseLlmApi;
  let state: CheckpointState;
  const policy = policyFor(model);
  // Under the 14,400 threshold by cn's estimate
  const history = [
    user("Fix the TASK_MARKER bug"),
    assistant(words("reasoning", 9_000)),
    user("the NEXT_ASK"),
    assistant(words("done", 1_000)),
    user("go on"),
  ];
  const shape = { model, systemMessage: "System prompt", tools: [] };
  const estimate = countTotalInputTokens({ ...shape, chatHistory: history });

  beforeEach(() => {
    process.env.NEXTCLI_COMPACTION = "checkpoint";
    resetCompactionMode();
    trace.events = [];
    state = createCheckpointState();
    llmApi = {
      chatCompletionStream: vi.fn().mockImplementation(async function* () {
        yield chunk("## Goal\nThe summary");
      }),
    } as unknown as BaseLlmApi;
  });

  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
    resetCompactionMode();
  });

  const compact = (items = history) =>
    handleAutoCompaction(items, model, llmApi, {
      isHeadless: true,
      ...shape,
      checkpoint: state,
    });
  /** The provider counted `promptTokens` for the request of all but the last item */
  const measured = (
    target: CheckpointState,
    promptTokens: number,
    items = history,
  ) =>
    recordAnchor(target, {
      ...shape,
      chatHistory: items.slice(0, -1),
      estimate: countTotalInputTokens({
        ...shape,
        chatHistory: items.slice(0, -1),
      }),
      promptTokens,
    });
  const calls = () => vi.mocked(llmApi.chatCompletionStream).mock.calls.length;

  it("stays below the threshold by cn's estimate", () => {
    expect(estimate).toBeLessThan(policy.threshold);
    expect(estimate * 1.5).toBeGreaterThan(policy.threshold);
  });

  it("compacts now when the provider's count is past waitAt though the estimate is under the threshold", async () => {
    measured(state, policy.waitAt);
    expect(
      requestTokens(state, { ...shape, chatHistory: history }).tokens,
    ).toBeGreaterThanOrEqual(policy.waitAt);

    const result = await compact();

    expect(result.wasCompacted).toBe(true);
    expect(result.keptMessages).toBeGreaterThan(0);
    expect(result.chatHistory.at(-1)).toBe(history.at(-1));
  });

  it("counts the user's message sent after the history, so a large last item can be folded, and not cn's continue prompt", async () => {
    // A checkpoint, then one item larger than a fold keeps: nothing older
    const resumed = [
      {
        ...assistant("Earlier summary"),
        conversationSummary: "Earlier summary",
      },
      assistant(`REPORT_START${words("report", 9_000)}`),
    ];
    recordAnchor(state, {
      ...shape,
      chatHistory: resumed,
      estimate: countTotalInputTokens({ ...shape, chatHistory: resumed }),
      promptTokens: policy.waitAt,
    });
    const check = (next: ChatHistoryItem) =>
      handleAutoCompaction(resumed, model, llmApi, {
        isHeadless: true,
        ...shape,
        checkpoint: state,
        followedBy: [next],
        beginsTurn: true,
      });

    // cn's own prompt: the model hasn't answered the last item yet
    const continued = await check(user(COMPACTION_NEXT_PROMPT));
    expect(continued).toMatchObject({
      wasCompacted: false,
      chatHistory: resumed,
    });
    expect(calls()).toBe(0);
    expect(trace.events.at(-1)?.attrs.reason).toBe(DecisionReason.NoProgress);

    // The user's next message (the TUI's send, a headless turn)
    const result = await check(user("And the next step?"));
    expect(result.wasCompacted).toBe(true);
    expect(JSON.stringify(result.chatHistory)).not.toContain("REPORT_START");
  });

  it("on a window too small for a head start, sends the request as it is under waitAt and starts no summary", async () => {
    expect(policy.background).toBe(false);
    measured(state, policy.threshold);
    const tokens = requestTokens(state, {
      ...shape,
      chatHistory: history,
    }).tokens;
    expect(tokens).toBeGreaterThanOrEqual(policy.threshold);
    expect(tokens).toBeLessThan(policy.waitAt);

    const result = await compact();

    expect(result).toMatchObject({ wasCompacted: false, chatHistory: history });
    expect(state.preparation).toBeUndefined();
    expect(calls()).toBe(0);
  });

  describe("on a window that prepares in the background", () => {
    // threshold 63,000, prepareAt 44,100, waitAt 70,500
    const wide = {
      ...model,
      defaultCompletionOptions: { contextLength: 80_000, maxTokens: 2_000 },
    } as ModelConfig;
    const policy = policyFor(wide);
    const shape = { model: wide, systemMessage: "System prompt", tools: [] };
    const history = [
      user("Fix the TASK_MARKER bug"),
      assistant(words("reasoning", 39_000)),
      user("the NEXT_ASK"),
      assistant(words("done", 4_400)),
      user("go on"),
    ];
    const compact = () =>
      handleAutoCompaction(history, wide, llmApi, {
        isHeadless: true,
        ...shape,
        checkpoint: state,
      });
    const measured = (target: CheckpointState, promptTokens: number) => {
      const request = { ...shape, chatHistory: history.slice(0, -1) };
      const estimate = countTotalInputTokens(request);
      recordAnchor(target, { ...request, estimate, promptTokens });
    };

    it("past the threshold, under waitAt, starts a summary and sends the request as it is, then commits it with no call of its own", async () => {
      measured(state, policy.threshold);
      const tokens = requestTokens(state, {
        ...shape,
        chatHistory: history,
      }).tokens;
      expect(tokens).toBeGreaterThanOrEqual(policy.threshold);
      expect(tokens).toBeLessThan(policy.waitAt);

      const sent = await compact();

      expect(sent).toMatchObject({ wasCompacted: false, chatHistory: history });
      expect(state.preparation).toBeDefined();
      await state.preparation!.result;
      expect(calls()).toBe(1);

      const committed = await compact();

      expect(committed.wasCompacted).toBe(true);
      expect(calls()).toBe(1);
      // The request it started beside went out while it was made
      expect(trace.events.at(-1)?.attrs).toMatchObject({
        trigger: "prepared",
        outcome: "compacted",
        ready: true,
        requestsWhilePreparing: 1,
      });
    });

    it("starts a summary of everything before a user's message that takes the request past the threshold", async () => {
      const before = history.slice(0, -1);
      measured(state, policy.prepareAt - 2_000);
      const message = user(`Also check this:${words("detail", 21_000)}`);
      const tokens = requestTokens(state, {
        ...shape,
        chatHistory: [...before, message],
      }).tokens;
      expect(tokens).toBeGreaterThanOrEqual(policy.threshold);
      expect(tokens).toBeLessThan(policy.waitAt);

      const result = await handleAutoCompaction(before, wide, llmApi, {
        isHeadless: true,
        ...shape,
        checkpoint: state,
        followedBy: [message],
        beginsTurn: true,
      });

      expect(result.wasCompacted).toBe(false);
      expect(state.preparation?.plan.folded).toHaveLength(before.length);
      await state.preparation!.result;
      expect(calls()).toBe(1);
    });

    it("below the threshold, leaves the summary to the response, which can fold what the model reads now", async () => {
      measured(state, 52_500);
      const tokens = requestTokens(state, {
        ...shape,
        chatHistory: history,
      }).tokens;
      expect(tokens).toBeGreaterThanOrEqual(policy.prepareAt);
      expect(tokens).toBeLessThan(policy.threshold);

      const result = await compact();

      expect(result.wasCompacted).toBe(false);
      expect(state.preparation).toBeUndefined();
      expect(calls()).toBe(0);
    });
  });

  it("makes no summary that can't free enough, and compacts in the same turn once a newer message makes the large one foldable", async () => {
    // The newest message is all a fold could free. The anchor puts the
    // ratio at its cap (2): folded, it must still fit the window at that
    const large = [
      user("Fix the TASK_MARKER bug"),
      assistant(words("reasoning", 7_000)),
    ];
    measured(state, policy.waitAt, large);

    const blocked = await compact(large);

    expect(blocked).toMatchObject({ wasCompacted: false, chatHistory: large });
    expect(calls()).toBe(0);
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      outcome: "blocked",
      reason: DecisionReason.NoProgress,
    });
    expect(trace.events.at(-1)?.attrs.foldable).toBeLessThan(policy.minFold);

    // No user turn in between: a newer message is enough
    const grown = [...large, user("go on")];
    const result = await compact(grown);

    expect(result.wasCompacted).toBe(true);
    expect(result.chatHistory.at(-1)).toBe(grown.at(-1));
  });

  describe("when the newest output fills the window", () => {
    const read = (output: string) =>
      step("Read", { filepath: "app.log" }, output);
    const logs = (newest: number) => [
      user("Read the TASK_MARKER logs"),
      read(`OLD_LOG${words("line", 6_000)}`),
      read(`NEW_LOG${words("line", newest)}`),
    ];

    it.each([
      ["leaves the summary less than its own size", 16_500],
      ["is larger than the window", 25_000],
    ])(
      "folds the older one and keeps the newest whole when it %s",
      async (_when, newest) => {
        const items = logs(newest);

        const result = await compact(items);

        expect(result.error).toBeUndefined();
        expect(result.wasCompacted).toBe(true);
        expect(JSON.stringify(result.chatHistory)).not.toContain("OLD_LOG");
        // The session keeps it whole: only the request may be cut
        expect(result.chatHistory.at(-1)).toBe(items.at(-1));
        expect(state.engine.turnFailures).toBe(0);
        // The summary got its own size, not what the output left
        const [request] = sent(llmApi);
        expect(request.max_tokens).toBe(2_000);
      },
    );

    it("commits when the next request has to give up answer room for what it keeps: the model's own text can't be cut", async () => {
      // The model writes to the cap it is sent
      vi.mocked(llmApi.chatCompletionStream).mockImplementation(
        async function* (body) {
          yield chunk(words("note", body.max_tokens ?? 0));
        },
      );
      const items = [
        ...logs(100).slice(0, 2),
        assistant(words("reasoning", 16_500)),
      ];

      const result = await compact(items);

      expect(result.error).toBeUndefined();
      expect(result.wasCompacted).toBe(true);
      expect(result.chatHistory.at(-1)).toBe(items.at(-1));
      const [request] = sent(llmApi);
      expect(request.max_tokens).toBe(2_000);
      // Over the window with the whole 2,000 kept for the answer, not with half
      const input = countTotalInputTokens({
        ...shape,
        chatHistory: result.chatHistory,
      });
      expect(input + 2_000).toBeGreaterThan(20_000 - 100);
      expect(input + 1_000).toBeLessThanOrEqual(20_000 - 100);
    });

    it("still fails when what it keeps can't be cut: a person's message", async () => {
      const items = [
        ...logs(100).slice(0, 2),
        user(`PASTED${words("line", 25_000)}`),
      ];

      const result = await compact(items);

      expect(result).toMatchObject({ wasCompacted: false, chatHistory: items });
      expect(result.error?.message).toContain("Can't compact");
      expect(calls()).toBe(0);
    });
  });

  it("does nothing by the estimate alone, with no measured count", async () => {
    const result = await compact();

    expect(result.wasCompacted).toBe(false);
    expect(llmApi.chatCompletionStream).not.toHaveBeenCalled();
  });

  it("stops after three failed compactions in a turn and leaves the history as it is", async () => {
    for (let i = 0; i < MAX_FAILED_COMPACTIONS_PER_TURN; i++) {
      state.engine = onFailed(state.engine);
    }
    for (let i = 0; i < FAILURE_COOLDOWN_CALLS; i++) {
      state.engine = onCall(state.engine);
    }

    const result = await handleAutoCompaction(history, model, llmApi, {
      isHeadless: true,
      ...shape,
      checkpoint: state,
      force: true,
    });

    expect(result).toMatchObject({ wasCompacted: false, chatHistory: history });
    expect(llmApi.chatCompletionStream).not.toHaveBeenCalled();
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      mode: "checkpoint",
      outcome: "blocked",
      reason: DecisionReason.TurnLimit,
    });
  });

  it("starts a user's turn before the compaction ahead of the message, and the run answering it keeps what that recorded", async () => {
    clearSessionCheckpointState();
    const session = sessionCheckpointState();
    measured(session, policy.waitAt);
    // The last turn used up its failures
    for (let i = 0; i < MAX_FAILED_COMPACTIONS_PER_TURN; i++) {
      session.engine = onFailed(session.engine);
    }
    // This one fails too: an empty summary
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        yield chunk("");
      },
    );

    // The TUI's send, or a headless turn, with no state of its own
    const result = await handleAutoCompaction(history, model, llmApi, {
      isHeadless: true,
      ...shape,
      beginsTurn: true,
    });
    expect(result.wasCompacted).toBe(false);
    expect(calls()).toBeGreaterThan(0);

    // The run for that message counts the failure toward its turn
    expect(startCheckpointRun(true)?.engine.turnFailures).toBe(1);
    // A run with no compaction before it starts its own turn
    expect(startCheckpointRun(true)?.engine.turnFailures).toBe(0);
  });

  it("pauses for three calls after a failed compaction", async () => {
    vi.mocked(llmApi.chatCompletionStream).mockImplementation(
      async function* () {
        yield chunk("");
      },
    );

    const failed = await handleAutoCompaction(history, model, llmApi, {
      isHeadless: true,
      ...shape,
      checkpoint: state,
      force: true,
    });
    expect(failed.wasCompacted).toBe(false);
    const calls = vi.mocked(llmApi.chatCompletionStream).mock.calls.length;

    const next = await handleAutoCompaction(history, model, llmApi, {
      isHeadless: true,
      ...shape,
      checkpoint: state,
      force: true,
    });
    expect(next.wasCompacted).toBe(false);
    expect(vi.mocked(llmApi.chatCompletionStream).mock.calls.length).toBe(
      calls,
    );
    expect(trace.events.at(-1)?.attrs).toMatchObject({
      outcome: "blocked",
      reason: DecisionReason.Cooldown,
    });
  });
});
