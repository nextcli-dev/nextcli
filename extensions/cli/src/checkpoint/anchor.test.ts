import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";
import { describe, expect, it, vi } from "vitest";

import { ContextOverflowError } from "../stream/contextOverflowError.js";
import { processStreamingResponse } from "../stream/streamChatResponse.js";
import { countTotalInputTokens } from "../util/tokenizer.js";

import { createCheckpointState, requestTokens } from "./state.js";

const model = {
  name: "m",
  provider: "openai",
  model: "gpt-4o",
  defaultCompletionOptions: { contextLength: 20_000, maxTokens: 2_000 },
} as ModelConfig;
const systemMessage = "You are a coding agent.";
const history: ChatHistoryItem[] = [
  {
    message: { role: "user", content: "Explain the failing test." },
    contextItems: [],
  },
];

function chunk(delta: Record<string, unknown>, usage?: object) {
  return {
    id: "test",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt-4o",
    choices: usage ? [] : [{ index: 0, delta, finish_reason: null }],
    ...(usage && { usage }),
  };
}

function api(chunks: unknown[], failWith?: Error): BaseLlmApi {
  return {
    chatCompletionStream: vi.fn().mockImplementation(async function* () {
      yield* chunks;
      if (failWith) {
        throw failWith;
      }
    }),
  } as unknown as BaseLlmApi;
}

const call = (llmApi: BaseLlmApi, isCompacting = false) => {
  const checkpoint = createCheckpointState();
  return {
    checkpoint,
    done: processStreamingResponse({
      chatHistory: history,
      model,
      llmApi,
      abortController: new AbortController(),
      systemMessage,
      isHeadless: true,
      isCompacting,
      checkpoint,
    }),
  };
};

const usage = { prompt_tokens: 900, completion_tokens: 5 };

describe("the usage anchor", () => {
  it("records the provider's count of a kept call next to the request's estimate", async () => {
    const { checkpoint, done } = call(
      api([chunk({ content: "Because." }), chunk({}, usage)]),
    );
    await done;

    const estimate = countTotalInputTokens({
      chatHistory: history,
      systemMessage,
      model,
    });
    expect(checkpoint.anchor).toMatchObject({
      promptTokens: 900,
      estimate,
      length: 1,
    });
    // The same request counts as the provider measured it
    expect(
      requestTokens(checkpoint, { model, chatHistory: history, systemMessage })
        .tokens,
    ).toBe(900);
  });

  it("records nothing for a summary call or a call without usage", async () => {
    const summary = call(
      api([chunk({ content: "Summary" }), chunk({}, usage)]),
      true,
    );
    await summary.done;
    expect(summary.checkpoint.anchor).toBeUndefined();

    const noUsage = call(api([chunk({ content: "Because." })]));
    await noUsage.done;
    expect(noUsage.checkpoint.anchor).toBeUndefined();
  });

  it("reports a provider's context-length rejection as a ContextOverflowError", async () => {
    const { done } = call(
      api([], new Error("This model's maximum context length is 20000 tokens")),
    );
    await expect(done).rejects.toBeInstanceOf(ContextOverflowError);
    await expect(done).rejects.toThrow("Context length exceeded");
  });
});
