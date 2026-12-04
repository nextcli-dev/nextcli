import { describe, expect, it } from "vitest";

import { isContextOverflowError } from "../../src/index.js";

// The OpenAI SDK's APIError: the text in message, the body's type and code
// beside it
const sdkError = (body: Record<string, unknown>) =>
  Object.assign(new Error(`400 ${String(body.message)}`), {
    status: 400,
    error: body,
    type: body.type,
    code: body.code,
    param: body.param,
  });

describe("isContextOverflowError", () => {
  // Messages as the adapters raise them: the OpenAI SDK's "<status> <message>",
  // and @nextcli/fetch's "HTTP <status> <where>: <body>"
  const overflows: [string, string][] = [
    [
      "Anthropic",
      'HTTP 400 https://api.anthropic.com/v1/messages: {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 208310 tokens > 200000 maximum"}}',
    ],
    [
      "Anthropic, older wording",
      "input length and max_tokens exceed context limit: 190000 + 16384 > 200000, decrease input length or max_tokens and try again",
    ],
    [
      "OpenAI Chat Completions",
      "400 This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens. Please reduce the length of the messages.",
    ],
    [
      "OpenAI Responses",
      "400 Your input exceeds the context window of this model. Please adjust your input and try again.",
    ],
    [
      "Mistral",
      "Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length",
    ],
    [
      "Bedrock",
      "ValidationException: The model returned the following errors: Input is too long for requested model.",
    ],
    [
      "DashScope",
      "400 <400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 98304]",
    ],
    [
      "Gemini",
      'HTTP 400: {"error":{"code":400,"message":"The input token count (1632254) exceeds the maximum number of tokens allowed (1048576).","status":"INVALID_ARGUMENT"}}',
    ],
    [
      "xAI",
      "400 This model's maximum prompt length is 131072 but the request contains 136973 tokens.",
    ],
    [
      "Moonshot",
      "400 Invalid request: Your request exceeded model token limit: 262144 (requested: 269030)",
    ],
    [
      "vLLM",
      "400 The decoder prompt (length 40000) is longer than the maximum model length of 32768. Make sure that `max_model_len` is no smaller than the number of text tokens.",
    ],
    [
      "llama.cpp server",
      "400 request (68183 tokens) exceeds the available context size (65536 tokens), try increasing it",
    ],
  ];

  it.each(overflows)("recognises %s", (_provider, message) => {
    expect(isContextOverflowError(new Error(message))).toBe(true);
    expect(isContextOverflowError(message)).toBe(true);
  });

  it("reads the code and type an SDK error keeps beside the message", () => {
    // How the Responses adapter raises a stream's failure
    expect(
      isContextOverflowError(
        Object.assign(new Error("Request failed"), {
          code: "context_length_exceeded",
          error: { code: "context_length_exceeded", message: "Request failed" },
        }),
      ),
    ).toBe(true);
    expect(
      isContextOverflowError({
        message: "400 status code",
        error: { type: "exceed_context_size_error", message: "" },
      }),
    ).toBe(true);
  });

  it("recognises an SDK error whose message names the overflow", () => {
    expect(
      isContextOverflowError(
        sdkError({
          message:
            "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
          type: "invalid_request_error",
          param: "messages",
          code: "context_length_exceeded",
        }),
      ),
    ).toBe(true);
  });

  it("keeps the broad OpenAI-style rule for an unlisted wording", () => {
    expect(
      isContextOverflowError(
        new Error(
          '400 {"type":"invalid_request_error","message":"context too big"}',
        ),
      ),
    ).toBe(true);
  });

  const others: [string, unknown][] = [
    [
      "an OpenAI schema error that says context",
      sdkError({
        message:
          "Invalid schema for response_format 'ModelComparisonResponse': In context=('properties', 'v1_approach'), 'additionalProperties' is required to be supplied and to be false.",
        type: "invalid_request_error",
        param: "response_format",
        code: null,
      }),
    ],
    // DashScope's code alone is not an overflow
    [
      "a DashScope max_tokens error",
      new Error(
        "400 <400> InternalError.Algo.InvalidParameter: Range of max_tokens should be [1, 131072]",
      ),
    ],
    ["a rate limit", new Error("429 Rate limit reached for requests")],
    ["a bad key", new Error("401 Incorrect API key provided")],
    [
      "another invalid request",
      new Error(
        '400 {"type":"invalid_request_error","message":"tools: bad schema"}',
      ),
    ],
    ["a mention of context alone", new Error("context canceled")],
    ["an empty error", new Error("")],
    ["null", null],
    ["a number", 400],
  ];

  it.each(others)("doesn't treat %s as an overflow", (_name, error) => {
    expect(isContextOverflowError(error)).toBe(false);
  });
});
