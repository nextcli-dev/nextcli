import { describe, expect, it, vi } from "vitest";

import { ChatMessage, CompletionOptions, ILLM, PromptLog, Tool } from "..";
import { BaseLLM } from "../llm";
import Anthropic from "../llm/llms/Anthropic";
import {
  abortCompaction,
  compactConversation,
  compactionKey,
  finishCompaction,
  startCompaction,
} from "./conversationCompaction";

/**
 * A model that compiles its requests as a real one does, dropping the oldest
 * messages that don't fit its window, and records what reaches it
 */
class SummaryModel extends BaseLLM {
  static providerName = "mock";
  received: ChatMessage[] | undefined;
  signal: AbortSignal | undefined;
  options: CompletionOptions | undefined;

  constructor(
    contextLength: number,
    completionOptions: Partial<CompletionOptions> = {},
  ) {
    super({
      model: "mock",
      contextLength,
      completionOptions: {
        model: "mock",
        maxTokens: 1000,
        ...completionOptions,
      },
    });
    this.templateMessages = undefined;
  }

  protected async *_streamChat(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
  ): AsyncGenerator<ChatMessage> {
    this.received = messages;
    this.signal = signal;
    this.options = options;
    yield { role: "assistant", content: "The token check was fixed." };
  }
}

/** A server that cuts the answer short to fit, as Ollama and llama.cpp do */
class ShorteningModel extends SummaryModel {
  readonly shortensAnswerToFit = true;
}

/** A log of `lines` distinct lines, about 7 tokens each */
const log = (name: string, lines: number) =>
  Array.from(
    { length: lines },
    (_, i) => `${name} line ${i}: request handled`,
  ).join("\n");

const toolTurn = (id: string, output: string): ChatMessage[] => [
  {
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id,
        type: "function",
        function: { name: "read_file", arguments: "{}" },
      },
    ],
  },
  { role: "tool", toolCallId: id, content: output },
];

// What the GUI builds with constructMessages: context, turns, tool results
const messages: ChatMessage[] = [
  { role: "user", content: "Fix @src/auth.ts\n\n<file contents>" },
  { role: "assistant", content: "Fixed the token check." },
];

describe("compactConversation", () => {
  it("summarizes the messages the GUI built, with the cancel signal", async () => {
    const model = new SummaryModel(32_000);
    const signal = new AbortController().signal;

    const result = await compactConversation({
      messages,
      currentModel: model,
      signal,
    });

    expect(result).toEqual({
      summary: "The token check was fixed.",
      shortenedOutputs: 0,
    });
    expect(model.received!.slice(0, 2)).toEqual(messages);
    expect(model.received![2]).toMatchObject({ role: "user" });
    expect(String(model.received![2].content)).toContain(
      "comprehensive summary",
    );
    expect(model.signal).toBe(signal);
  });

  it("sends a checkpoint request as the turn's own, with its tools and the output cap", async () => {
    const model = new SummaryModel(32_000, { maxTokens: 16_384 });
    const tool = {
      type: "function",
      displayTitle: "Read",
      readonly: true,
      group: "built-in",
      function: { name: "read_file", parameters: { type: "object" } },
    } as unknown as Tool;
    // The turn's request up to the cut, then the instruction
    const request: ChatMessage[] = [
      { role: "system", content: "The agent prompt" },
      ...messages,
      { role: "user", content: "Write a checkpoint of the conversation." },
    ];

    await compactConversation({
      messages: request,
      currentModel: model,
      signal: new AbortController().signal,
      checkpoint: { options: { tools: [tool], maxTokens: 1_800 } },
    });

    // Nothing appended: the instruction is the request's last message
    expect(model.received).toEqual(request);
    expect(model.options).toMatchObject({ maxTokens: 1_800 });
    expect(model.options?.tools?.map((t) => t.function.name)).toEqual([
      "read_file",
    ]);
  });

  it("keeps a checkpoint summary's cap within the model's own maxTokens", async () => {
    // The cap's floor passes a model whose maxTokens is 1,000
    const model = new SummaryModel(32_000);

    await compactConversation({
      messages,
      currentModel: model,
      signal: new AbortController().signal,
      checkpoint: { options: { maxTokens: 4_000 } },
    });

    expect(model.options?.maxTokens).toBe(1_000);
  });

  it.each([
    {
      kept: "the model's configured thinking budget",
      model: { maxTokens: 16_384, reasoningBudgetTokens: 2_048 },
      turn: {},
      sent: 6_048,
    },
    {
      kept: "the turn's thinking budget",
      model: { maxTokens: 16_384, reasoningBudgetTokens: 2_048 },
      turn: { reasoningBudgetTokens: 1_024 },
      sent: 5_024,
    },
    {
      kept: "a thinking budget, within the model's own maxTokens",
      model: { maxTokens: 5_000, reasoningBudgetTokens: 2_048 },
      turn: {},
      sent: 5_000,
    },
    {
      kept: "no thinking budget",
      model: { maxTokens: 16_384 },
      turn: {},
      sent: 4_000,
    },
    {
      kept: "no thinking budget when thinking is off",
      model: { maxTokens: 16_384, reasoningBudgetTokens: 2_048 },
      turn: { thinking: "off" as const },
      sent: 4_000,
    },
  ])(
    "puts $kept on top of a checkpoint summary's cap",
    async ({ model: options, turn, sent }) => {
      const model = new SummaryModel(32_000, options);

      await compactConversation({
        messages,
        currentModel: model,
        signal: new AbortController().signal,
        checkpoint: { options: { maxTokens: 4_000, ...turn } },
      });

      expect(model.options?.maxTokens).toBe(sent);
    },
  );

  it.each([
    {
      thinking: "the budget the turn's effort gives",
      model: {},
      turn: { thinking: "shown" as const, reasoningEffort: "medium" },
      budget: 8_192,
    },
    {
      thinking: "the default budget of thinking shown",
      model: {},
      turn: { thinking: "shown" as const },
      budget: 2_048,
    },
    {
      thinking: "the configured budget with thinking shown",
      model: { reasoningBudgetTokens: 6_000 },
      turn: { thinking: "shown" as const },
      budget: 6_000,
    },
    {
      thinking: "no budget with thinking off, whatever is configured",
      model: { reasoningBudgetTokens: 8_000 },
      turn: { thinking: "off" as const },
      budget: 0,
    },
  ])(
    "sends a Claude summary $thinking, as the turn sends it, with the cap's room beside it",
    async ({ model: configured, turn, budget }) => {
      const model = new Anthropic({
        apiKey: "test-api-key",
        model: "claude-sonnet-4-5",
        contextLength: 200_000,
        completionOptions: {
          model: "claude-sonnet-4-5",
          maxTokens: 32_000,
          ...configured,
        },
      });
      let sent: CompletionOptions | undefined;
      vi.spyOn(model, "streamChat").mockImplementation(
        async function* (
          _messages,
          _signal,
          options,
        ): AsyncGenerator<ChatMessage, PromptLog> {
          sent = { ...model.completionOptions, ...options };
          yield { role: "assistant", content: "The token check was fixed." };
          return {
            modelTitle: "claude",
            modelProvider: "anthropic",
            prompt: "",
            completion: "",
          };
        },
      );

      await compactConversation({
        messages,
        currentModel: model,
        signal: new AbortController().signal,
        checkpoint: { options: { ...turn, maxTokens: 4_000 } },
      });

      const request = model.convertArgs(sent!);
      const turnRequest = model.convertArgs({
        ...model.completionOptions,
        ...turn,
      });
      // The turn's thinking, so its cached messages are read
      expect(request.thinking).toEqual(turnRequest.thinking);
      const budgetTokens =
        request.thinking?.type === "enabled"
          ? request.thinking.budget_tokens
          : 0;
      expect(budgetTokens).toBe(budget);
      expect(request.max_tokens - budgetTokens).toBe(4_000);
    },
  );

  it("shortens tool outputs to fit, so the summary covers the start too", async () => {
    const model = new SummaryModel(4_000);
    const transcript: ChatMessage[] = [
      { role: "user", content: "REQUIREMENT: keep the public API unchanged." },
      ...toolTurn("t1", log("server", 700)),
      ...toolTurn("t2", log("worker", 700)),
      { role: "assistant", content: "Found the cause in the worker." },
      { role: "user", content: "Now fix it" },
      { role: "assistant", content: "Fixed." },
    ];

    const result = await compactConversation({
      messages: transcript,
      currentModel: model,
      signal: new AbortController().signal,
    });

    expect(result.shortenedOutputs).toBe(2);
    // Every message reached the model: none was dropped to fit
    expect(model.received).toHaveLength(transcript.length + 1);
    expect(model.received![0].content).toBe(
      "REQUIREMENT: keep the public API unchanged.",
    );
    const outputs = model.received!.filter((m) => m.role === "tool");
    for (const output of outputs) {
      expect(output.content).toMatch(/characters of tool output truncated\)$/);
      expect(output.content.length).toBeGreaterThan(500);
    }
  });

  it("fits a checkpoint request to the window as the provider counts it, by the anchor the GUI sends", async () => {
    // Fits a 12,000 window with the 1,800 cap by core's estimate; at half
    // again it doesn't
    const request: ChatMessage[] = [
      { role: "system", content: "The agent prompt" },
      { role: "user", content: "REQUIREMENT: keep the public API unchanged." },
      ...toolTurn("t1", log("server", 400)),
      ...toolTurn("t2", log("worker", 400)),
      { role: "user", content: "Write a checkpoint of the conversation." },
    ];
    const compact = (anchorRatio?: number) =>
      compactConversation({
        messages: request,
        currentModel: new SummaryModel(12_000, { maxTokens: 16_384 }),
        signal: new AbortController().signal,
        checkpoint: { options: { maxTokens: 1_800 }, anchorRatio },
      });

    expect((await compact()).shortenedOutputs).toBe(0);
    expect((await compact(1.5)).shortenedOutputs).toBe(2);
  });

  it.each([
    {
      server: "a server that cuts the answer short to fit (Ollama)",
      // The compiler keeps only 1,000 for the answer, not the 10,000 cap
      model: () => new ShorteningModel(40_000, { maxTokens: 16_384 }),
      maxTokens: 10_000,
      answer: 1_000,
      lines: 1_360,
    },
    {
      server: "a server whose cap passes a quarter of the shrunk window",
      // At 1.5 the compiler would keep a quarter of the window it is given
      model: () => new SummaryModel(12_000, { maxTokens: 16_384 }),
      maxTokens: 3_000,
      answer: 3_000,
      lines: 312,
    },
  ])(
    "fits an anchored checkpoint request to the window beside the answer's room on $server",
    async ({ model, maxTokens, answer, lines }) => {
      const request: ChatMessage[] = [
        { role: "system", content: "The agent prompt" },
        {
          role: "user",
          content: "REQUIREMENT: keep the public API unchanged.",
        },
        ...toolTurn("t1", log("server", lines)),
        ...toolTurn("t2", log("worker", lines)),
        { role: "user", content: "Write a checkpoint of the conversation." },
      ];
      const compact = (currentModel: SummaryModel, anchorRatio?: number) =>
        compactConversation({
          messages: request,
          currentModel,
          signal: new AbortController().signal,
          checkpoint: { options: { maxTokens }, anchorRatio },
        });
      const anchored = model();

      expect((await compact(model())).shortenedOutputs).toBe(0);
      expect((await compact(anchored, 1.5)).shortenedOutputs).toBe(2);
      // What reached the model, as the provider counts it, leaves the answer
      // its room in the window
      const sent = anchored.compileChatMessages(
        anchored.received!,
        {},
        undefined,
        true,
      ).snapshot!.used;
      expect(Math.ceil(sent * 1.5) + answer).toBeLessThanOrEqual(
        anchored.contextLength,
      );
    },
  );

  it("stops fitting when the compaction is cancelled", async () => {
    const model = new SummaryModel(4_000);
    const controller = new AbortController();
    controller.abort();

    await expect(
      compactConversation({
        messages: [
          { role: "user", content: "Check the logs" },
          ...toolTurn("t1", log("server", 700)),
        ],
        currentModel: model,
        signal: controller.signal,
      }),
    ).rejects.toThrow("aborted");
    expect(model.received).toBeUndefined();
  });

  it("refuses a conversation that doesn't fit even with outputs shortened", async () => {
    const model = new SummaryModel(4_000);
    const transcript: ChatMessage[] = [
      { role: "user", content: log("pasted", 400) },
      { role: "assistant", content: "Read it." },
      { role: "user", content: log("pasted again", 400) },
      ...toolTurn("t1", log("server", 700)),
    ];

    await expect(
      compactConversation({
        messages: transcript,
        currentModel: model,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("too long to summarize in this model's window");
    expect(model.received).toBeUndefined();
  });

  it("keeps only the text of a summary with images", async () => {
    const model = {
      compileChatMessages: () => ({ didPrune: false }),
      chat: vi.fn(async () => ({
        role: "assistant",
        content: [
          { type: "text", text: "Summary" },
          { type: "imageUrl", imageUrl: { url: "data:image/png;base64,AA" } },
        ],
      })),
    } as unknown as ILLM;

    await expect(
      compactConversation({
        messages,
        currentModel: model,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ summary: "Summary", shortenedOutputs: 0 });
  });

  it("keeps a reasoning model's thinking out of the summary", async () => {
    class ThinkingModel extends SummaryModel {
      protected async *_streamChat(): AsyncGenerator<ChatMessage> {
        yield { role: "thinking", content: "The user wants a summary. " };
        yield { role: "thinking", content: "Let me write it." };
        yield { role: "assistant", content: "# Conversation Summary\n\n" };
        yield { role: "assistant", content: "The token check was fixed." };
      }
    }

    await expect(
      compactConversation({
        messages,
        currentModel: new ThinkingModel(32_000),
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      summary: "# Conversation Summary\n\nThe token check was fixed.",
      shortenedOutputs: 0,
    });
  });

  it("fails when the model only thinks, so nothing replaces the conversation", async () => {
    // A reply cut off by max_tokens before the answer
    class ThinkingOnlyModel extends SummaryModel {
      protected async *_streamChat(): AsyncGenerator<ChatMessage> {
        yield { role: "thinking", content: "The user wants a summary." };
      }
    }

    await expect(
      compactConversation({
        messages,
        currentModel: new ThinkingOnlyModel(32_000),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("empty summary");
  });

  it("fails on an empty summary, so nothing replaces the conversation", async () => {
    const model = new SummaryModel(32_000);
    vi.spyOn(model, "chat").mockResolvedValue({
      role: "assistant",
      content: "  ",
    });

    await expect(
      compactConversation({
        messages,
        currentModel: model,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("empty summary");
  });

  it("lets a model error through", async () => {
    const model = new SummaryModel(32_000);
    vi.spyOn(model, "chat").mockRejectedValue(new Error("401 invalid api key"));

    await expect(
      compactConversation({
        messages,
        currentModel: model,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("401 invalid api key");
  });
});

describe("compactions in progress", () => {
  it("can be cancelled by session and message", () => {
    const key = compactionKey("session-1", "message-4");
    const controller = startCompaction(key);

    abortCompaction(compactionKey("session-1", "message-3"));
    expect(controller.signal.aborted).toBe(false);

    abortCompaction(key);
    expect(controller.signal.aborted).toBe(true);
    finishCompaction(key, controller);
  });

  it("cancels an older compaction of the same message for a newer one", () => {
    const key = compactionKey("session-2", "message-1");
    const first = startCompaction(key);
    const second = startCompaction(key);

    expect(first.signal.aborted).toBe(true);
    // The older one finishing doesn't untrack the newer one
    finishCompaction(key, first);
    abortCompaction(key);
    expect(second.signal.aborted).toBe(true);
    finishCompaction(key, second);
  });

  it("is forgotten once finished", () => {
    const key = compactionKey("session-3", "message-0");
    const controller = startCompaction(key);
    finishCompaction(key, controller);

    abortCompaction(key);
    expect(controller.signal.aborted).toBe(false);
  });
});
