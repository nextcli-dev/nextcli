import { APIError, OpenAI } from "openai/index";
import { describe, expect, it } from "vitest";

import { constructLlmApi } from "../index.js";

const OVERFLOW =
  "Your input exceeds the context window of this model. Please adjust your input and try again.";

const response = (status: string, error: object | null = null) => ({
  id: "resp_1",
  object: "response",
  created_at: 1,
  model: "gpt-5.4-mini",
  status,
  error,
  output: [],
});

/**
 * The adapter for api.openai.com with the real SDK and its stream helper,
 * reading events from a 200 the way the API sends them
 */
function api(events: { type: string }[]) {
  const openai = constructLlmApi({
    provider: "openai",
    apiKey: "sk-test",
  }) as unknown as { openai: OpenAI; chatCompletionStream: Function };
  const body = events
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
  openai.openai = new OpenAI({
    apiKey: "sk-test",
    baseURL: "https://api.openai.com/v1/",
    fetch: async () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  return openai;
}

async function drain(stream: AsyncIterable<unknown>) {
  const chunks: unknown[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
}

const stream = (events: { type: string }[]) =>
  api(events).chatCompletionStream(
    {
      model: "gpt-5.4-mini",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
    },
    new AbortController().signal,
  ) as AsyncIterable<unknown>;

describe("a Responses stream that fails after it started", () => {
  const created = {
    type: "response.created",
    sequence_number: 0,
    response: response("in_progress"),
  };

  it.each([
    [
      "response.failed",
      {
        type: "response.failed",
        sequence_number: 1,
        response: response("failed", {
          code: "context_length_exceeded",
          message: OVERFLOW,
        }),
      },
    ],
    [
      "error",
      {
        type: "error",
        sequence_number: 1,
        code: "context_length_exceeded",
        message: OVERFLOW,
        param: null,
      },
    ],
  ])("raises the provider's error on %s", async (_type, failure) => {
    const failed = drain(stream([created, failure]));

    await expect(failed).rejects.toBeInstanceOf(APIError);
    await expect(failed).rejects.toMatchObject({
      message: OVERFLOW,
      code: "context_length_exceeded",
    });
  });

  it("still ends a completed stream normally", async () => {
    const chunks = await drain(
      stream([
        created,
        {
          type: "response.output_item.added",
          sequence_number: 1,
          output_index: 0,
          item: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            status: "in_progress",
            content: [{ type: "output_text", text: "", annotations: [] }],
          },
        } as { type: string },
        {
          type: "response.output_text.delta",
          sequence_number: 2,
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "Hello",
        } as { type: string },
        {
          type: "response.completed",
          sequence_number: 3,
          response: response("completed"),
        },
      ]),
    );

    expect(chunks).toEqual([
      expect.objectContaining({
        choices: [expect.objectContaining({ delta: { content: "Hello" } })],
      }),
    ]);
  });
});
