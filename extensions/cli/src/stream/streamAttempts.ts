import type { ContextSnapshot } from "@nextcli/context";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.mjs";

import type { RequestPrefix } from "../context/snapshot.js";
import type { StreamAttemptHooks } from "../util/exponentialBackoff.js";
import { estimateOutputTokens } from "../util/tokenizer.js";

import { ReasoningAccumulator } from "./reasoning.js";
import {
  describeError,
  hasGeneratedToken,
  priceAbortedPreparation,
  recordFailedCall,
  recordStreamTelemetry,
  reportsUsage,
} from "./streamChatResponse.helpers.js";
import type { SubagentCall } from "./streamChatResponse.types.js";
import { readCallEnd } from "./turnContinuation.js";
import type { RecordUsage } from "./usageLedger.js";

/**
 * What a discarded attempt produced before it failed, and its output tokens
 * when it reported no usage: the same estimate a finished call gets
 */
function summarizeAttempt(chunks: ChatCompletionChunk[], model: any) {
  const reasoning = new ReasoningAccumulator();
  const toolCalls: string[] = [];
  const calls = new Map<number, { name: string; argumentsStr: string }>();
  let content = "";
  for (const chunk of chunks) {
    const delta: any = chunk.choices?.[0]?.delta ?? {};
    reasoning.add(delta);
    content += delta.content ?? "";
    for (const call of delta.tool_calls ?? []) {
      if (call.function?.name) toolCalls.push(call.function.name);
      const sofar = calls.get(call.index ?? 0) ?? {
        name: "",
        argumentsStr: "",
      };
      sofar.name += call.function?.name ?? "";
      sofar.argumentsStr += call.function?.arguments ?? "";
      calls.set(call.index ?? 0, sofar);
    }
  }
  return {
    call: {
      finishReason: chunks.reduce(readCallEnd, {}).finishReason,
      contentChars: content.length,
      reasoningChars: reasoning.chars(),
      toolCalls,
    },
    outputTokens: estimateOutputTokens(model, {
      content,
      reasoning: reasoning.result(),
      toolCalls: calls.values(),
    }),
  };
}

/**
 * Follows the attempts of one model call that may be retried.
 *
 * - The first token is stamped when it arrives, not when the finished
 *   attempt is released, so time to first token stays what it says.
 * - An attempt that fails after producing tokens may already be billed. Its
 *   usage is recorded like a finished call, so --max-cost and the token limits
 *   see it: the provider's usage when it arrived, otherwise an estimate. It is
 *   the one record of that attempt, retried or not.
 */
export function trackStreamAttempts(options: {
  requestStartTime: number;
  model: any;
  tools?: any[];
  /** The same snapshot the kept attempt writes on llm.request */
  context?: ContextSnapshot;
  prefix?: RequestPrefix;
  abortSignal: AbortSignal;
  /**
   * The request's input tokens, for an attempt that failed before its usage
   * chunk: the count its fit check used (in checkpoint mode, cn's estimate
   * scaled by the anchor's ratio)
   */
  estimateInputTokens: () => number;
  /** A compaction's summary call: a discarded attempt is tagged as one */
  summary?: boolean;
  /** A checkpoint preparation's summary call: its id */
  preparation?: string;
  /** A subagent's call: tagged, and its retries added to its usage */
  subagent?: SubagentCall;
  /** Counts each attempt against the run's limits */
  recordUsage?: RecordUsage;
}): StreamAttemptHooks<ChatCompletionChunk> & {
  firstTokenAt: () => number | undefined;
  /**
   * The trace fields for the next record of this call. A retry sends what
   * the discarded attempt sent, so it extends that attempt.
   */
  traced: () => { context?: ContextSnapshot; prefix?: RequestPrefix };
  /**
   * Records the call when it threw, unless the attempt the error ended, or
   * whose retry it stopped, is already recorded: a preparation stopped before
   * any chunk is priced from `inputTokens`, any other failure is recorded
   * unpriced
   */
  failed: (error: unknown, aborted: boolean, inputTokens: number) => void;
} {
  let firstTokenAt: number | undefined;
  const recordedErrors = new WeakSet<object>();
  const isRecorded = (error: unknown) =>
    typeof error === "object" && error !== null && recordedErrors.has(error);
  let retried = false;
  const traced = () => {
    const { context, prefix } = options;
    if (!retried || !prefix) {
      return { context, prefix };
    }
    const { changed: _changed, ...sent } = prefix;
    return { context, prefix: { ...sent, extendsPrevious: true } };
  };

  return {
    firstTokenAt: () => firstTokenAt,
    traced,
    failed: (error, aborted, inputTokens) => {
      const stoppedRetryOf = error instanceof Error ? error.cause : undefined;
      if (isRecorded(error) || isRecorded(stoppedRetryOf)) {
        return;
      }
      const { model, requestStartTime, summary, preparation, subagent } =
        options;
      const failure = { model, requestStartTime, ...traced() };
      if (aborted && preparation) {
        priceAbortedPreparation({
          ...failure,
          inputTokens,
          preparation,
          recordUsage: options.recordUsage,
        });
      } else {
        recordFailedCall({
          ...failure,
          error,
          aborted,
          summary,
          preparation,
          subagent,
        });
      }
    },
    onChunk: (chunk) => {
      if (firstTokenAt === undefined && hasGeneratedToken(chunk)) {
        firstTokenAt = Date.now();
      }
    },
    onDiscardedAttempt: (chunks, error) => {
      const ttftMs =
        firstTokenAt === undefined
          ? undefined
          : firstTokenAt - options.requestStartTime;
      firstTokenAt = undefined;
      if (typeof error === "object" && error !== null) {
        recordedErrors.add(error);
      }
      const usage = [...chunks]
        .reverse()
        .find((chunk) => reportsUsage(chunk.usage))?.usage;
      const attempt = summarizeAttempt(chunks, options.model);
      const record = traced();
      retried = true;
      recordStreamTelemetry({
        requestStartTime: options.requestStartTime,
        responseEndTime: Date.now(),
        inputTokens: usage?.prompt_tokens ?? options.estimateInputTokens(),
        outputTokens: usage?.completion_tokens ?? attempt.outputTokens,
        model: options.model,
        tools: options.tools,
        fullUsage: usage,
        ...record,
        skipLastUsage: options.summary,
        subagent: options.subagent,
        recordUsage: options.recordUsage,
        call: {
          ...attempt.call,
          ttftMs,
          discarded: true,
          aborted: options.abortSignal.aborted || undefined,
          preparation: options.preparation,
          ...describeError(error),
        },
      });
    },
  };
}
