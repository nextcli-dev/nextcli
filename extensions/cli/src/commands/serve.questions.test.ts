import {
  ALL_SKIPPED_TEXT,
  DISMISS_TEXT,
  normalizeQuestionArgs,
} from "@nextcli/ask-question";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { quizService } from "../services/QuizService.js";
import { askQuestionTool } from "../tools/askQuestion.js";
import { ToolInterruptedError } from "../tools/toolInterruptedError.js";

import { ServeQuestions } from "./serve.questions.js";

const set = normalizeQuestionArgs({
  questions: [{ question: "Which?", options: ["A", "B"] }],
});
const skip = { dismissed: false, answers: [{ status: "skipped" }] };

describe("ServeQuestions", () => {
  let client: ServeQuestions;

  beforeEach(() => {
    vi.useFakeTimers();
    client = new ServeQuestions();
  });

  afterEach(() => {
    client.dispose();
    vi.useRealTimers();
  });

  it("leaves a bare server unable to ask or wait for an answer", async () => {
    expect(quizService.canAskQuestions()).toBe(false);
    expect(client.pending).toBeNull();
    await expect(askQuestionTool.run(set)).rejects.toThrow(/Nobody can answer/);
  });

  it("publishes the normalized set and passes choices, text and skips to the tool", async () => {
    const { args } = await askQuestionTool.preprocess!({
      questions: [
        { question: "Which?", options: ["A", "B"] },
        { question: "Features?", options: ["X", "Y"], multiSelect: true },
        "Name?",
        "Notes?",
      ],
    });
    client.poll();
    const result = askQuestionTool.run(args);
    await Promise.resolve();
    const requestId = client.pending!.requestId;
    expect(JSON.parse(JSON.stringify(client.pending))).toEqual({
      requestId,
      set: args,
    });
    client.answer({
      requestId,
      answers: {
        dismissed: false,
        answers: [
          { status: "answered", selected: ["B"] },
          { status: "answered", selected: ["Y", "X"], other: "Z" },
          { status: "answered", selected: [], other: "  Alex " },
          { status: "skipped" },
        ],
      },
    });
    expect(client.pending).toBeNull();
    expect(() => client.answer({ requestId, answers: skip })).toThrow();
    const text = await result;
    expect(text).toContain("→ B");
    expect(text).toContain("→ X; Y");
    expect(text).toContain('Other: "Z"');
    expect(text).toContain('→ "Alex"');
    expect(text).toContain("→ Skipped");
  });

  it("rejects malformed answers without consuming the pending request", async () => {
    client.poll();
    const result = askQuestionTool.run(set);
    await Promise.resolve();
    const pending = client.pending!;
    const { requestId } = pending;
    const invalid = [
      { status: "unknown" },
      { status: "skipped", selected: ["A"] },
      { status: "answered", selected: "A" },
      { status: "answered", selected: ["C"] },
      { status: "answered", selected: ["A", "A"] },
      { status: "answered", selected: ["A", "B"] },
      { status: "answered", selected: ["A"], other: "B" },
      { status: "answered", selected: [], other: 1 },
      { status: "answered", selected: [], other: " " },
    ];
    for (const body of [
      null,
      { requestId },
      { requestId, answers: { dismissed: "yes" } },
      { requestId, answers: { dismissed: true, answers: [] } },
      { requestId, answers: { dismissed: false, answers: [] } },
      ...invalid.map((answer) => ({
        requestId,
        answers: { dismissed: false, answers: [answer] },
      })),
    ]) {
      expect(() => client.answer(body)).toThrow();
      expect(client.pending).toBe(pending);
    }
    client.answer({ requestId, answers: skip });
    await expect(result).resolves.toBe(ALL_SKIPPED_TEXT);
  });

  it("forgets aborted prompts and rejects their IDs when the next one opens", async () => {
    client.poll();
    const controller = new AbortController();
    const first = askQuestionTool.run(set, {
      signal: controller.signal,
      toolCallId: "first",
      parallelToolCallCount: 2,
    });
    const second = askQuestionTool.run(set);
    await Promise.resolve();
    const old = client.pending!.requestId;
    controller.abort();
    expect(client.pending).toBeNull();
    await expect(first).rejects.toBeInstanceOf(ToolInterruptedError);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => client.answer({ requestId: old, answers: skip })).toThrow();
    client.answer({
      requestId: client.pending!.requestId,
      answers: { dismissed: true },
    });
    await expect(second).resolves.toBe(DISMISS_TEXT);
  });

  it("refreshes on polls, then releases both visible and queued prompts on timeout", async () => {
    client.poll();
    const first = askQuestionTool.run(set);
    const second = askQuestionTool.run(set);
    await Promise.resolve();
    const requestId = client.pending!.requestId;
    vi.advanceTimersByTime(10_000);
    client.poll();
    vi.advanceTimersByTime(14_999);
    expect(client.pending?.requestId).toBe(requestId);
    expect(quizService.listenerCount("questionRequested")).toBe(1);
    vi.advanceTimersByTime(1);
    expect(client.pending).toBeNull();
    expect(quizService.canAskQuestions()).toBe(false);
    await expect(first).resolves.toBe(ALL_SKIPPED_TEXT);
    await expect(second).rejects.toThrow(/Nobody can answer/);
    expect(() => client.answer({ requestId, answers: skip })).toThrow();

    client.poll();
    const next = askQuestionTool.run(set);
    await Promise.resolve();
    client.answer({ requestId: client.pending!.requestId, answers: skip });
    await expect(next).resolves.toBe(ALL_SKIPPED_TEXT);
  });

  it("releases a pending prompt on shutdown and ignores late polls", async () => {
    client.poll();
    const result = askQuestionTool.run(set);
    await Promise.resolve();
    client.dispose();
    client.poll();
    await expect(result).resolves.toBe(ALL_SKIPPED_TEXT);
    expect(client.pending).toBeNull();
    expect(quizService.canAskQuestions()).toBe(false);
    expect(quizService.listenerCount("questionAnswered")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
