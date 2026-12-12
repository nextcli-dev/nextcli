import { type BaseLlmApi, constructLlmApi } from "@nextcli/openai-adapters";
import { vi } from "vitest";

import {
  chatCompletionStreamWithBackoff,
  ExponentialBackoffOptions,
  isContextLengthError,
  isRetryableError,
  isUnfinishedStreamError,
  withExponentialBackoff,
} from "./exponentialBackoff.js";

function calculateDelay(
  attempt: number,
  options: Required<ExponentialBackoffOptions>,
): number {
  const baseDelay =
    options.initialDelay * Math.pow(options.backoffMultiplier, attempt);
  const cappedDelay = Math.min(baseDelay, options.maxDelay);

  if (options.jitter) {
    // Add jitter: randomize between 50% and 100% of the calculated delay
    return Math.floor(cappedDelay * (0.5 + Math.random() * 0.5));
  }

  return cappedDelay;
}

describe("exponentialBackoff utilities", () => {
  describe("isRetryableError", () => {
    it("should return true for network connection errors", () => {
      const error = { code: "ECONNRESET" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for DNS resolution errors", () => {
      const error = { code: "ENOTFOUND" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for timeout errors", () => {
      const error = { code: "ETIMEDOUT" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for 429 Too Many Requests", () => {
      const error = { status: 429 };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for 502 Bad Gateway", () => {
      const error = { status: 502 };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for 503 Service Unavailable", () => {
      const error = { status: 503 };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for 504 Gateway Timeout", () => {
      const error = { status: 504 };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for server errors", () => {
      const error = { type: "server_error" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for rate limit errors", () => {
      const error = { type: "rate_limit_exceeded" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for EPIPE errors", () => {
      const error = { code: "EPIPE" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for ECONNREFUSED errors", () => {
      const error = { code: "ECONNREFUSED" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for Anthropic overloaded errors", () => {
      const error = { message: "The service is overloaded" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for premature close errors", () => {
      const error = { message: "Error: Premature close" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for premature end errors", () => {
      const error = { message: "Premature end of response" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for connection reset errors", () => {
      const error = { message: "Connection reset by peer" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for socket hang up errors", () => {
      const error = { message: "socket hang up" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return true for aborted connection errors", () => {
      const error = { message: "Request aborted" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should handle case insensitive error messages", () => {
      const error = { message: "PREMATURE CLOSE" };
      expect(isRetryableError(error)).toBe(true);
    });

    it("should return false for 400 Bad Request", () => {
      const error = { status: 400 };
      expect(isRetryableError(error)).toBe(false);
    });

    it("should return false for 401 Unauthorized", () => {
      const error = { status: 401 };
      expect(isRetryableError(error)).toBe(false);
    });

    it("should return false for 403 Forbidden", () => {
      const error = { status: 403 };
      expect(isRetryableError(error)).toBe(false);
    });

    it("should return false for 404 Not Found", () => {
      const error = { status: 404 };
      expect(isRetryableError(error)).toBe(false);
    });

    it("should return false for client errors", () => {
      const error = { type: "client_error" };
      expect(isRetryableError(error)).toBe(false);
    });

    it("should return false for validation errors", () => {
      const error = { type: "validation_error" };
      expect(isRetryableError(error)).toBe(false);
    });

    it("should return false for unknown errors", () => {
      const error = { message: "Unknown error" };
      expect(isRetryableError(error)).toBe(false);
    });

    it("should return false for errors without relevant properties", () => {
      const error = {};
      expect(isRetryableError(error)).toBe(false);
    });

    it("should return false for null error", () => {
      expect(isRetryableError(null)).toBe(false);
    });

    it("should return false for undefined error", () => {
      expect(isRetryableError(undefined)).toBe(false);
    });

    it("should return false for string errors", () => {
      expect(isRetryableError("Error message")).toBe(false);
    });

    it("should handle errors with both code and status", () => {
      const retryableError = { code: "ECONNRESET", status: 200 };
      expect(isRetryableError(retryableError)).toBe(true);

      const nonRetryableError = { code: "INVALID_REQUEST", status: 429 };
      expect(isRetryableError(nonRetryableError)).toBe(true); // Status takes precedence
    });

    it("should handle errors with both status and type", () => {
      const error = { status: 429, type: "client_error" };
      expect(isRetryableError(error)).toBe(true); // Status check comes first
    });
  });

  describe("isUnfinishedStreamError", () => {
    it("retries a stream that died with an unrecognized message", () => {
      expect(isUnfinishedStreamError(new Error("provider stream failed"))).toBe(
        true,
      );
    });

    it("does not retry a 400, a context-length error, or a local exception", () => {
      expect(isUnfinishedStreamError({ status: 400, message: "no" })).toBe(
        false,
      );
      expect(
        isUnfinishedStreamError(new Error("maximum context length exceeded")),
      ).toBe(false);
      expect(isUnfinishedStreamError(new TypeError("bug"))).toBe(false);
      expect(isUnfinishedStreamError(new ReferenceError("bug"))).toBe(false);
      expect(isUnfinishedStreamError(new SyntaxError("bug"))).toBe(false);
    });

    it("does not retry an overflow a stream reports after it started", () => {
      // A Responses stream ends with an error event, after a 200
      expect(
        isUnfinishedStreamError(
          new Error(
            "Your input exceeds the context window of this model. Please adjust your input and try again.",
          ),
        ),
      ).toBe(false);
      expect(
        isUnfinishedStreamError(
          new Error(
            "InternalError.Algo.InvalidParameter: Range of input length should be [1, 98304]",
          ),
        ),
      ).toBe(false);
    });

    it("reads statusCode as well as status", () => {
      expect(
        isUnfinishedStreamError({ statusCode: 400, message: "bad request" }),
      ).toBe(false);
      expect(isUnfinishedStreamError({ statusCode: 503 })).toBe(true);
      expect(isRetryableError({ statusCode: 503 })).toBe(true);
      expect(isRetryableError({ statusCode: 401 })).toBe(false);
    });

    it("still retries a timeout or a rate limit during the stream", () => {
      expect(isUnfinishedStreamError({ status: 408 })).toBe(true);
      expect(isUnfinishedStreamError({ status: 429 })).toBe(true);
    });
  });

  describe("calculateDelay", () => {
    const defaultOptions: Required<ExponentialBackoffOptions> = {
      maxRetries: 3,
      initialDelay: 1000,
      maxDelay: 30000,
      backoffMultiplier: 2,
      jitter: false,
      hiddenRetries: 2,
    };

    it("should calculate exponential backoff without jitter", () => {
      expect(calculateDelay(0, defaultOptions)).toBe(1000);
      expect(calculateDelay(1, defaultOptions)).toBe(2000);
      expect(calculateDelay(2, defaultOptions)).toBe(4000);
      expect(calculateDelay(3, defaultOptions)).toBe(8000);
    });

    it("should respect maximum delay", () => {
      const options = { ...defaultOptions, maxDelay: 5000 };
      expect(calculateDelay(0, options)).toBe(1000);
      expect(calculateDelay(1, options)).toBe(2000);
      expect(calculateDelay(2, options)).toBe(4000);
      expect(calculateDelay(3, options)).toBe(5000); // Capped at maxDelay
      expect(calculateDelay(4, options)).toBe(5000); // Still capped
    });

    it("should handle different backoff multipliers", () => {
      const options = { ...defaultOptions, backoffMultiplier: 3 };
      expect(calculateDelay(0, options)).toBe(1000);
      expect(calculateDelay(1, options)).toBe(3000);
      expect(calculateDelay(2, options)).toBe(9000);
      expect(calculateDelay(3, options)).toBe(27000);
    });

    it("should handle different initial delays", () => {
      const options = { ...defaultOptions, initialDelay: 500 };
      expect(calculateDelay(0, options)).toBe(500);
      expect(calculateDelay(1, options)).toBe(1000);
      expect(calculateDelay(2, options)).toBe(2000);
    });

    it("should add jitter when enabled", () => {
      const options = { ...defaultOptions, jitter: true };

      // Mock Math.random to return 0.5 (middle of jitter range)
      const originalRandom = Math.random;
      vi.spyOn(Math, "random").mockReturnValue(0.5);

      // With jitter factor of 0.5 + 0.5 * 0.5 = 0.75
      expect(calculateDelay(0, options)).toBe(750); // 1000 * 0.75
      expect(calculateDelay(1, options)).toBe(1500); // 2000 * 0.75

      // Restore Math.random
      Math.random = originalRandom;
    });

    it("should handle minimum jitter", () => {
      const options = { ...defaultOptions, jitter: true };

      // Mock Math.random to return 0 (minimum jitter)
      const originalRandom = Math.random;
      Math.random = vi.fn(() => 0);

      // With jitter factor of 0.5 + 0.5 * 0 = 0.5
      expect(calculateDelay(0, options)).toBe(500); // 1000 * 0.5
      expect(calculateDelay(1, options)).toBe(1000); // 2000 * 0.5

      // Restore Math.random
      Math.random = originalRandom;
    });

    it("should handle maximum jitter", () => {
      const options = { ...defaultOptions, jitter: true };

      // Mock Math.random to return 1 (maximum jitter)
      const originalRandom = Math.random;
      Math.random = vi.fn(() => 1);

      // With jitter factor of 0.5 + 0.5 * 1 = 1.0
      expect(calculateDelay(0, options)).toBe(1000); // 1000 * 1.0
      expect(calculateDelay(1, options)).toBe(2000); // 2000 * 1.0

      // Restore Math.random
      Math.random = originalRandom;
    });

    it("should apply jitter after applying max delay cap", () => {
      const options = { ...defaultOptions, maxDelay: 3000, jitter: true };

      // Mock Math.random to return 0.5
      const originalRandom = Math.random;
      Math.random = vi.fn(() => 0.5);

      // calculateDelay(2, options) would be 4000, but capped at 3000
      // Then jitter applied: 3000 * 0.75 = 2250
      expect(calculateDelay(2, options)).toBe(2250);

      // Restore Math.random
      Math.random = originalRandom;
    });

    it("should handle zero attempt", () => {
      expect(calculateDelay(0, defaultOptions)).toBe(1000);
    });

    it("should handle fractional multipliers", () => {
      const options = { ...defaultOptions, backoffMultiplier: 1.5 };
      expect(calculateDelay(0, options)).toBe(1000);
      expect(calculateDelay(1, options)).toBe(1500);
      expect(calculateDelay(2, options)).toBe(2250);
    });

    it("should handle edge case with multiplier of 1", () => {
      const options = { ...defaultOptions, backoffMultiplier: 1 };
      expect(calculateDelay(0, options)).toBe(1000);
      expect(calculateDelay(1, options)).toBe(1000);
      expect(calculateDelay(2, options)).toBe(1000);
    });

    it("should handle very large attempt numbers", () => {
      const options = { ...defaultOptions, maxDelay: 60000 };
      expect(calculateDelay(10, options)).toBe(60000); // Should be capped
    });
  });
});

// The OpenAI adapter on api.openai.com reads a Responses stream; the provider
// can report an overflow in it after a 200, as an error event or a failed
// response, before or after the first token
describe("an overflow a Responses stream reports", () => {
  const OVERFLOW =
    "Your input exceeds the context window of this model. Please adjust your input and try again.";
  const created = {
    type: "response.created",
    sequence_number: 0,
    response: { id: "resp_1", created_at: 1, model: "gpt-5.4-mini" },
  };
  const token = {
    type: "response.output_text.delta",
    sequence_number: 1,
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta: "Let me",
  };
  const failed = {
    type: "response.failed",
    sequence_number: 2,
    response: {
      id: "resp_1",
      status: "failed",
      error: { code: "context_length_exceeded", message: OVERFLOW },
    },
  };
  // The code alone names the overflow
  const errorEvent = {
    type: "error",
    sequence_number: 2,
    code: "context_length_exceeded",
    message: "Request failed",
    param: null,
  };

  it.each([
    ["a failed response before any output", [created, failed]],
    ["a failed response after the first token", [created, token, failed]],
    ["an error event before any output", [created, errorEvent]],
    ["an error event after the first token", [created, token, errorEvent]],
  ])("raises %s once, as an overflow", async (_name, events) => {
    const llmApi = constructLlmApi({ provider: "openai", apiKey: "sk-test" })!;
    const { responses } = (
      llmApi as unknown as { openai: { responses: { stream: () => unknown } } }
    ).openai;
    const stream = vi.spyOn(responses, "stream").mockImplementation(() =>
      (async function* () {
        yield* events;
      })(),
    );

    const run = withExponentialBackoff(
      (signal) =>
        chatCompletionStreamWithBackoff(
          llmApi,
          {
            model: "gpt-5.4-mini",
            messages: [{ role: "user", content: "Hi" }],
            stream: true,
          },
          signal,
        ),
      new AbortController().signal,
      { initialDelay: 1, maxDelay: 1, jitter: false },
    );
    let raised: unknown;
    try {
      for await (const _chunk of run) {
        // drain
      }
    } catch (error) {
      raised = error;
    }

    expect(isContextLengthError(raised)).toBe(true);
    expect(raised).toMatchObject({ code: "context_length_exceeded" });
    expect(stream).toHaveBeenCalledTimes(1);
  });
});

describe("a request aborted while it waits to retry", () => {
  // A minute's wait: the request stops when the abort comes, so a stopped
  // summary call is recorded before cn exits
  const slow = { initialDelay: 60_000, maxDelay: 60_000, jitter: false };
  const reset = () =>
    Object.assign(new Error("Connection reset"), { code: "ECONNRESET" });

  it("stops a stream's retry at once", async () => {
    const controller = new AbortController();
    const open = vi.fn(async () => {
      // After this failure, while the retry waits
      setImmediate(() => controller.abort());
      throw reset();
    });

    const run = withExponentialBackoff(open, controller.signal, slow);

    await expect(run.next()).rejects.toThrow("Request aborted");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("stops the retry of a call that failed to open at once", async () => {
    const controller = new AbortController();
    const chatCompletionStream = vi.fn(() => {
      setImmediate(() => controller.abort());
      throw reset();
    });

    await expect(
      chatCompletionStreamWithBackoff(
        { chatCompletionStream } as unknown as BaseLlmApi,
        { model: "gpt-4o", messages: [], stream: true },
        controller.signal,
        slow,
      ),
    ).rejects.toThrow("Request aborted");
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
  });
});
