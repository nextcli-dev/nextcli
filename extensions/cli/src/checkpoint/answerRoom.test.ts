import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import type { ModelConfig } from "@nextcli/config-yaml";
import type { BaseLlmApi } from "@nextcli/openai-adapters";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { processStreamingResponse } from "../stream/streamChatResponse.js";
import { thinkingBudgetOf } from "../stream/streamChatResponse.types.js";
import { countTotalInputTokens } from "../util/tokenizer.js";

import { withLeastAnswerRoom } from "./answerRoom.js";
import { resetCompactionMode } from "./mode.js";
import { createCheckpointState } from "./state.js";

const WINDOW = 20_000;
const model = {
  name: "m",
  provider: "openai",
  model: "gpt-4o",
  defaultCompletionOptions: { contextLength: WINDOW, maxTokens: 4_000 },
} as ModelConfig;
const systemMessage = "You are a coding agent.";

/** A task, a step, then a log just read: `tokens` or so in all */
function historyOf(tokens: number): ChatHistoryItem[] {
  const read = (id: string, output: string) => {
    const toolCall = {
      id,
      type: "function",
      function: { name: "Read", arguments: '{"filepath":"app.log"}' },
    };
    return {
      message: { role: "assistant", content: "", toolCalls: [toolCall] },
      contextItems: [],
      toolCallStates: [
        {
          toolCallId: id,
          toolCall,
          status: "done",
          parsedArgs: {},
          output: [{ name: "Read", description: "", content: output }],
        },
      ],
    };
  };
  return [
    { message: { role: "user", content: "Read the logs" }, contextItems: [] },
    read("call-1", "FIRST_STEP"),
    read("call-2", `LOG_START${" line".repeat(tokens)} LOG_END`),
  ] as unknown as ChatHistoryItem[];
}

describe("the room a request leaves for its answer", () => {
  beforeEach(() => {
    process.env.NEXTCLI_COMPACTION = "checkpoint";
    resetCompactionMode();
  });

  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
    resetCompactionMode();
  });

  /** Sends a request, and returns what the provider got */
  async function send(
    chatHistory: ChatHistoryItem[],
    options: { checkpoint: boolean; model?: ModelConfig; maxTokens?: number },
  ) {
    const llmApi = {
      chatCompletionStream: vi.fn().mockImplementation(async function* () {
        yield {
          choices: [
            { index: 0, delta: { content: "Done." }, finish_reason: "stop" },
          ],
        };
        yield { choices: [], usage: { prompt_tokens: 17_000 } };
      }),
    } as unknown as BaseLlmApi;
    const checkpoint = options.checkpoint ? createCheckpointState() : undefined;
    await processStreamingResponse({
      chatHistory,
      model: options.model ?? model,
      llmApi,
      abortController: new AbortController(),
      systemMessage,
      isHeadless: true,
      checkpoint,
      maxTokens: options.maxTokens,
    });
    const body = vi.mocked(llmApi.chatCompletionStream).mock
      .calls[0][0] as unknown as { messages: unknown[]; max_tokens?: number };
    return { text: JSON.stringify(body.messages), body, checkpoint };
  }

  const isWhole = (text: string) =>
    text.includes("FIRST_STEP") && text.includes("LOG_END");

  it("gives up some of it before it cuts the conversation", async () => {
    const history = historyOf(16_800);
    const estimate = countTotalInputTokens({
      chatHistory: history,
      systemMessage,
      model,
    });
    // Over the window with the whole 4,000, not with the 2,000 it must keep
    expect(estimate + 4_000).toBeGreaterThan(WINDOW);
    expect(estimate + 2_000).toBeLessThan(WINDOW - 100);

    const { text, body, checkpoint } = await send(history, {
      checkpoint: true,
    });

    expect(isWhole(text)).toBe(true);
    // All the window has left, less the safety buffer
    expect(body.max_tokens).toBe(WINDOW - estimate - 100);
    // Sent whole, so the provider's count of it anchors the next one
    expect(checkpoint?.anchor?.promptTokens).toBe(17_000);
  });

  it("keeps the whole reserve for a request that fits, and cuts one that leaves less than half of it", async () => {
    const fits = await send(historyOf(10_000), { checkpoint: true });
    expect(isWhole(fits.text)).toBe(true);
    expect(fits.body.max_tokens).toBe(4_000);

    const tooLong = await send(historyOf(19_000), { checkpoint: true });
    expect(isWhole(tooLong.text)).toBe(false);
    expect(tooLong.body.max_tokens).toBe(4_000);
    expect(tooLong.checkpoint?.anchor).toBeUndefined();
  });

  it("changes nothing in legacy mode, nor for a last call with its own max_tokens", async () => {
    const legacy = await send(historyOf(16_800), { checkpoint: false });
    expect(isWhole(legacy.text)).toBe(false);
    expect(legacy.body.max_tokens).toBe(4_000);

    const last = await send(historyOf(16_800), {
      checkpoint: true,
      maxTokens: 900,
    });
    expect(last.body.max_tokens).toBe(900);
  });

  it("halves only what a Claude thinking budget leaves, and nothing when the budget would change", async () => {
    const claude = (maxTokens: number, reasoningBudgetTokens: number) =>
      ({
        name: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        defaultCompletionOptions: {
          contextLength: 64_000,
          maxTokens,
          reasoning: true,
          reasoningBudgetTokens,
        },
      }) as ModelConfig;

    const roomy = claude(16_000, 6_000);
    expect(thinkingBudgetOf(roomy)).toBe(6_000);
    const least = withLeastAnswerRoom(roomy);
    expect(least.defaultCompletionOptions?.maxTokens).toBe(11_000);
    expect(thinkingBudgetOf(least)).toBe(6_000);

    // Anthropic keeps 1,024 tokens beside the budget: halving the 1,500 left
    // would shrink it, and a new budget misses the cached conversation
    const tight = claude(7_500, 6_000);
    expect(thinkingBudgetOf(tight)).toBe(6_000);
    expect(withLeastAnswerRoom(tight)).toBe(tight);
  });
});
