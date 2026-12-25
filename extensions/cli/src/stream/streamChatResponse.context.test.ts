import { describe, expect, it, vi } from "vitest";

const traceEvent = vi.hoisted(() => vi.fn());

vi.mock("../trace/trace.js", () => ({
  traceEvent,
  traceEnabled: () => false,
  // Chains are tested in context/snapshot.prefix.test.ts
  withTraceChain: (loop: unknown) => loop,
  currentTraceChain: () => ({}),
}));

vi.mock("../util/logger.js", () => ({
  logger: { verbose: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  clearLastResponseUsage,
  getLastResponseUsage,
} from "../context/lastUsage.js";
import { logger } from "../util/logger.js";

import { recordStreamTelemetry } from "./streamChatResponse.helpers.js";

describe("request context on the trace", () => {
  it("writes the snapshot on the trace and leaves it off the log line", () => {
    const context = {
      window: 2000,
      used: 10,
      threshold: {
        tokens: 1000,
        action: "auto-compaction" as const,
        steps: [{ label: "model context length", tokens: 2000 }],
      },
      segments: [],
      largestToolResults: [],
    };
    recordStreamTelemetry({
      requestStartTime: 0,
      responseEndTime: 1,
      inputTokens: 10,
      outputTokens: 2,
      model: { provider: "openai", model: "gpt-6.1-sol" },
      context,
      call: {},
    });
    expect(traceEvent).toHaveBeenCalledWith(
      "llm.request",
      expect.objectContaining({ context }),
      expect.any(Object),
    );
    const logged = vi.mocked(logger.verbose).mock.calls.at(-1)?.[1] as
      | Record<string, unknown>
      | undefined;
    expect(logged?.context).toBeUndefined();
  });

  it("remembers only a kept response that carried provider usage", () => {
    clearLastResponseUsage();
    const model = { provider: "openai", model: "gpt-6.1-sol" };
    const base = {
      requestStartTime: 0,
      responseEndTime: 1,
      model,
      call: {},
    };

    recordStreamTelemetry({
      ...base,
      inputTokens: 10,
      outputTokens: 2,
    });
    expect(getLastResponseUsage()).toBeUndefined();

    recordStreamTelemetry({
      ...base,
      inputTokens: 10,
      outputTokens: 2,
      fullUsage: { prompt_tokens: 9, completion_tokens: 3 },
      call: { discarded: true },
    });
    expect(getLastResponseUsage()).toBeUndefined();

    recordStreamTelemetry({
      ...base,
      inputTokens: 10,
      outputTokens: 2,
      fullUsage: { prompt_tokens: 40, completion_tokens: 8 },
      skipLastUsage: true,
    });
    expect(getLastResponseUsage()).toBeUndefined();

    recordStreamTelemetry({
      ...base,
      inputTokens: 0,
      outputTokens: 0,
      fullUsage: { prompt_tokens: 12, completion_tokens: 4 },
    });
    expect(getLastResponseUsage()).toEqual(
      expect.objectContaining({ promptTokens: 12, completionTokens: 4 }),
    );
  });

  it("tags a subagent's calls, adds them up for it, and keeps the main session's last response", () => {
    clearLastResponseUsage();
    const base = {
      requestStartTime: 0,
      responseEndTime: 1,
      model: { provider: "openai", model: "gpt-6.1-sol" },
      inputTokens: 0,
      outputTokens: 0,
      call: {},
    };
    recordStreamTelemetry({
      ...base,
      fullUsage: { prompt_tokens: 12, completion_tokens: 4 },
    });
    traceEvent.mockClear();
    const subagent = {
      name: "reader",
      toolCallId: "call_1",
      usage: { calls: 0, promptTokens: 0, completionTokens: 0, cost: 0 },
    };

    // A retry that was discarded, then the kept call
    recordStreamTelemetry({
      ...base,
      fullUsage: { prompt_tokens: 100, completion_tokens: 5 },
      subagent,
      call: { discarded: true },
    });
    const cost = recordStreamTelemetry({
      ...base,
      fullUsage: { prompt_tokens: 900, completion_tokens: 50 },
      subagent,
    });

    // The status bar and /context show the main session's request
    expect(getLastResponseUsage()).toEqual(
      expect.objectContaining({ promptTokens: 12, completionTokens: 4 }),
    );
    // One call kept; both priced
    expect(subagent.usage).toMatchObject({
      calls: 1,
      promptTokens: 1000,
      completionTokens: 55,
    });
    expect(subagent.usage.cost).toBeGreaterThan(cost);
    // Both trace records name the subagent; neither is a compaction summary
    for (const [, attrs] of traceEvent.mock.calls) {
      expect(attrs.subagent).toEqual({ name: "reader", toolCallId: "call_1" });
      expect(attrs.purpose).toBeUndefined();
    }
    expect(traceEvent).toHaveBeenCalledTimes(2);
  });
});
