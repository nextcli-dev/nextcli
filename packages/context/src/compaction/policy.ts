import type { ThresholdStep } from "../types.js";

/** The buffer below the output reserve never exceeds this */
export const COMPACTION_BUFFER_CAP = 15_000;
/** Compaction fires at this share of the room left after the output reserve */
export const COMPACTION_BUFFER_RATIO = 0.8;
/** A summary is prepared from this share of the threshold on */
export const PREPARE_RATIO = 0.8;
/** A compaction must be able to free this share of the threshold */
export const MIN_FOLD_RATIO = 0.2;
/**
 * A summary is prepared beside the conversation only when at least this many
 * tokens lie between its start (`prepareAt`) and the request that needs it
 * (`waitAt`). A summary takes 13-33 s (Qwen, median 18 s) while a run that
 * reads files adds 7-9K tokens every 5 s. At 64K with a 16K reserve that is
 * 14K tokens, one or two reads: runs still waited 13 s of those 18, and the
 * summaries folded too little or were never used. At 128K it is 27K.
 */
export const MIN_HEAD_START = 20_000;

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
  // The first whole token at or above 80%, so `used >= prepareAt` (the CLI's
  // amber line) means the same as `used >= 0.8 * threshold`
  const prepareAt = Math.ceil(PREPARE_RATIO * threshold);
  const waitAt = threshold + Math.floor(buffer / 2);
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
