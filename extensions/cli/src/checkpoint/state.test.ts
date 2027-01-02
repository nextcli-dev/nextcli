import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { ModelConfig } from "@nextcli/config-yaml";
import { FAILURE_COOLDOWN_CALLS, onFailed } from "@nextcli/context";
import { afterEach, describe, expect, it } from "vitest";

import { resetCompactionMode } from "./mode.js";
import {
  clearSessionCheckpointState,
  countCheckpointCall,
  createCheckpointState,
  recordKeptCall,
  sessionCheckpointState,
  startCheckpointRun,
} from "./state.js";

const model = {
  name: "m",
  provider: "openai",
  model: "gpt-4o",
  defaultCompletionOptions: { contextLength: 20_000, maxTokens: 2_000 },
} as ModelConfig;
const history: ChatHistoryItem[] = [
  { message: { role: "user", content: "Explain the test" }, contextItems: [] },
];

describe("recordKeptCall", () => {
  const whole = { removed: 0, shortened: 0 };
  const usage = { prompt_tokens: 900 };
  const call = (
    options: { isCompacting?: boolean; aborted?: boolean } = {},
  ) => {
    const abortController = new AbortController();
    if (options.aborted) {
      abortController.abort();
    }
    return {
      model,
      chatHistory: history,
      checkpoint: createCheckpointState(),
      isCompacting: options.isCompacting,
      abortController,
    };
  };

  it("anchors a whole call of the conversation that reported its prompt tokens", () => {
    const kept = call();
    recordKeptCall(kept, whole, usage, 700);
    expect(kept.checkpoint.anchor).toMatchObject({
      promptTokens: 900,
      estimate: 700,
    });
  });

  it.each([
    ["a summary call", call({ isCompacting: true }), whole, usage, 700],
    ["an interrupted call", call({ aborted: true }), whole, usage, 700],
    [
      "a request with turns left out to fit",
      call(),
      { removed: 1, shortened: 0 },
      usage,
      700,
    ],
    [
      "a request with outputs shortened to fit",
      call(),
      { removed: 0, shortened: 1 },
      usage,
      700,
    ],
    ["usage with no number", call(), whole, { prompt_tokens: "900" }, 700],
    ["no usage", call(), whole, undefined, 700],
    ["a count of zero", call(), whole, { prompt_tokens: 0 }, 700],
    ["no estimate", call(), whole, usage, undefined],
  ])("anchors nothing for %s", (_, kept, fitted, reported, estimate) => {
    recordKeptCall(kept, fitted, reported, estimate);
    expect(kept.checkpoint.anchor).toBeUndefined();
  });
});

describe("a run's checkpoint state", () => {
  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
    resetCompactionMode();
    clearSessionCheckpointState();
  });
  const checkpointMode = () => {
    process.env.NEXTCLI_COMPACTION = "checkpoint";
    resetCompactionMode();
  };

  it("is none in legacy mode", () => {
    process.env.NEXTCLI_COMPACTION = "legacy";
    resetCompactionMode();
    expect(startCheckpointRun(true)).toBeUndefined();
    expect(startCheckpointRun(false)).toBeUndefined();
  });

  it("is the session's for the main session and a fresh one for a subagent", () => {
    checkpointMode();
    const session = sessionCheckpointState();
    session.engine = onFailed(session.engine);

    const subagent = startCheckpointRun(false);
    expect(subagent).not.toBe(session);
    expect(subagent?.engine.cooldown).toBe(0);
    // The subagent's run leaves the session's limits alone
    subagent!.engine = onFailed(subagent!.engine);
    expect(session.engine.turnFailures).toBe(1);

    expect(startCheckpointRun(true)).toBe(session);
  });

  it("starts over on /clear and /resume", () => {
    const before = sessionCheckpointState();
    clearSessionCheckpointState();
    expect(sessionCheckpointState()).not.toBe(before);
  });

  it("ends the pause after a failure once three calls are counted", () => {
    const state = createCheckpointState();
    state.engine = onFailed(state.engine);
    for (let i = 0; i < FAILURE_COOLDOWN_CALLS; i++) {
      expect(state.engine.cooldown).toBeGreaterThan(0);
      countCheckpointCall(state);
    }
    expect(state.engine.cooldown).toBe(0);
    // Legacy mode has no state to count on
    expect(() => countCheckpointCall(undefined)).not.toThrow();
  });
});
