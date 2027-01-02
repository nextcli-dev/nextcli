import type { ThresholdStep } from "../types.js";

/** The buffer below the output reserve never exceeds this */
export const COMPACTION_BUFFER_CAP = 15_000;
/** Compaction fires at this share of the room left after the output reserve */
export const COMPACTION_BUFFER_RATIO = 0.8;
/** A summary is prepared from between these shares of the threshold on */
const EARLIEST_PREPARE_RATIO = 0.7;
const LATEST_PREPARE_RATIO = 0.8;
/**
 * Between them, as late as leaves this many tokens before the request that
 * needs the summary (`waitAt`): later folds more and wastes fewer summaries.
 * A summary takes 13-33 s (Qwen, median 18 s) while a run that reads files
 * adds 7-9K tokens every 4-5 s. From 27K before `waitAt`, as 80% leaves at
 * 128K, it was 4 and 6 s late.
 */
const HEAD_START = 40_000;
/** A compaction must be able to free this share of the threshold */
export const MIN_FOLD_RATIO = 0.2;
/**
 * A summary is prepared beside the conversation only when at least this many
 * tokens lie between `prepareAt` and `waitAt`. A 64K window with a 16K reserve
 * has 17K, about two reads. With 14K there, runs waited for most of each
 * summary, and the summaries folded too little or were never used. At 128K it
 * is 36K.
 */
const MIN_HEAD_START = 25_000;

export interface CompactionPolicy {
  window: number;
  outputReserve: number;
  buffer: number;
  /** Compaction runs when the input reaches this */
  threshold: number;
  /** A summary may be prepared in the background from this on */
  prepareAt: number;
  /** A compaction that can't free this much isn't worth a summary call */
  minFold: number;
  /**
   * Past the threshold, requests go on while a summary is prepared, up to
   * this: half the buffer runs ahead, half stays as margin for the count
   */
  waitAt: number;
  /**
   * Whether a run prepares summaries beside its own calls: the window leaves
   * at least `MIN_HEAD_START` for it. Without, it compacts when a request
   * reaches `waitAt`, from the request just answered: everything the model
   * has read is folded, and the provider reads it from its cache.
   */
  background: boolean;
  /** False when the output reserve leaves no room for input */
  valid: boolean;
  steps: ThresholdStep[];
}

/**
 * When to compact, for a window and the output it reserves. The buffer is
 * the larger of the reserve and 20% of the room after it, capped at 15K and
 * at half that room, so a small window with a large reserve (8K of 16K)
 * still gets a positive threshold. Never throws: a reserve that fills the
 * window gives `valid: false`, and the host decides what to say.
 */
export function compactionPolicy(input: {
  window: number;
  outputReserve: number;
}): CompactionPolicy {
  const { window, outputReserve } = input;
  const ratioBuffer = Math.ceil(
    (1 - COMPACTION_BUFFER_RATIO) * (window - outputReserve),
  );
  const buffer = Math.min(
    Math.max(outputReserve, ratioBuffer),
    COMPACTION_BUFFER_CAP,
    Math.floor((window - outputReserve) / 2),
  );
  const threshold = window - outputReserve - buffer;
  const waitAt = threshold + Math.floor(buffer / 2);
  const prepareAt = Math.max(
    Math.ceil(EARLIEST_PREPARE_RATIO * threshold),
    Math.min(Math.ceil(LATEST_PREPARE_RATIO * threshold), waitAt - HEAD_START),
  );
  return {
    window,
    outputReserve,
    buffer,
    threshold,
    prepareAt,
    minFold: Math.ceil(MIN_FOLD_RATIO * threshold),
    waitAt,
    background: waitAt - prepareAt >= MIN_HEAD_START,
    valid: threshold > 0,
    steps: [
      { label: "model context length", tokens: window },
      { label: "output reserve", tokens: -outputReserve },
      { label: "buffer", tokens: -buffer },
    ],
  };
}
