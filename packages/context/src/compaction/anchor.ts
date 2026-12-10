import type { JournalSourceItem } from "../items.js";
import { historyKey } from "./keys.js";

/** A ratio of measured to estimated above this is taken as this */
export const MAX_ANCHOR_RATIO = 2;

/**
 * What the provider measured for one request, next to what the host
 * estimated for the same request. Later estimates are corrected by it while
 * the request prefix is unchanged and the history only grew.
 */
export interface UsageAnchor {
  /** The provider's prompt tokens, cache reads and writes included */
  promptTokens: number;
  /** The host's estimate of the same request */
  estimate: number;
  /** The host's key for the system prompt and tools it sent */
  prefixKey: string;
  /** How many history items the request sent */
  length: number;
  /** The key of all of them (`historyKey`) */
  key: string;
  /**
   * The highest ratio of measured to estimated seen in the conversation
   * under this prefix, this anchor's own included. The provider counts some
   * content far above the estimate and other content less (Claude: the
   * eval's data files 1.9–1.95×, prose and checkpoint summaries about 1.5×),
   * so a ratio taken after a compaction, from prose, under-counts the next
   * large read by up to a third.
   */
  peakRatio?: number;
}

export enum TokenSource {
  Anchored = "anchored",
  Estimated = "estimated",
}

export interface AnchoredTokens {
  tokens: number;
  source: TokenSource;
}

/**
 * The anchor of a request. It carries the `previous` anchor's peak ratio
 * while the prefix (model, system prompt, tools) is the same: a new model
 * counts with its own tokenizer.
 */
export function makeAnchor(input: {
  promptTokens: number;
  estimate: number;
  prefixKey: string;
  history: JournalSourceItem[];
  previous?: UsageAnchor;
}): UsageAnchor {
  const { history, previous } = input;
  const carried =
    previous && previous.prefixKey === input.prefixKey
      ? Math.max(previous.peakRatio ?? 0, ownRatio(previous))
      : 0;
  return {
    promptTokens: input.promptTokens,
    estimate: input.estimate,
    prefixKey: input.prefixKey,
    length: history.length,
    key: historyKey(history, history.length),
    peakRatio: Math.max(ownRatio(input), carried),
  };
}

/** The anchor's own measured over estimated; 0 when it can't say */
function ownRatio(
  anchor: Pick<UsageAnchor, "promptTokens" | "estimate">,
): number {
  return anchor.promptTokens > 0 && anchor.estimate > 0
    ? anchor.promptTokens / anchor.estimate
    : 0;
}

/**
 * How much the estimate under-counts: the highest ratio measured in the
 * conversation (`peakRatio`), clamped to 1–2 (Claude's count ran up to
 * 1.95× cn's estimate on the eval's fixture). An over-estimating tokenizer
 * keeps its margin. 1 without a usable anchor.
 */
export function anchorRatio(anchor: UsageAnchor | undefined): number {
  if (!anchor || anchor.promptTokens <= 0 || anchor.estimate <= 0) {
    return 1;
  }
  return Math.min(
    Math.max(ownRatio(anchor), anchor.peakRatio ?? 0, 1),
    MAX_ANCHOR_RATIO,
  );
}

/**
 * The tokens the next request will use: the anchor's measured count plus
 * what was added since, scaled up by the highest ratio the conversation
 * measured (`anchorRatio`; Qwen's provider count runs 15–35% above cn's
 * estimate). The scale never shrinks the added part, so an over-estimating
 * tokenizer keeps its margin. When the prefix changed, the history no longer
 * extends the anchored one (a compaction, rewind or edit) or the estimate
 * shrank, the measured count no longer applies: the estimate is scaled by
 * that ratio instead, since the first request after a compaction is the one
 * that must not under-count.
 */
export function anchoredTokens(
  anchor: UsageAnchor | undefined,
  now: { estimate: number; prefixKey: string; history: JournalSourceItem[] },
): AnchoredTokens {
  if (!anchor || anchor.promptTokens <= 0 || anchor.estimate <= 0) {
    return { tokens: now.estimate, source: TokenSource.Estimated };
  }
  const ratio = anchorRatio(anchor);
  const estimated = {
    tokens: Math.ceil(now.estimate * ratio),
    source: TokenSource.Estimated,
  };
  if (
    anchor.prefixKey !== now.prefixKey ||
    now.history.length < anchor.length ||
    now.estimate < anchor.estimate
  ) {
    return estimated;
  }
  if (historyKey(now.history, anchor.length) !== anchor.key) {
    return estimated;
  }
  return {
    tokens:
      anchor.promptTokens + Math.ceil((now.estimate - anchor.estimate) * ratio),
    source: TokenSource.Anchored,
  };
}
