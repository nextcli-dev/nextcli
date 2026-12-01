import type { JournalSourceItem } from "../items.js";
import { itemKey } from "./keys.js";

/** A ratio of measured to estimated above this is taken as this */
export const MAX_ANCHOR_RATIO = 1.5;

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
  /** The key of the last of them */
  lastKey?: string;
}

export enum TokenSource {
  Anchored = "anchored",
  Estimated = "estimated",
}

export interface AnchoredTokens {
  tokens: number;
  source: TokenSource;
}

export function makeAnchor(input: {
  promptTokens: number;
  estimate: number;
  prefixKey: string;
  history: JournalSourceItem[];
}): UsageAnchor {
  const { history } = input;
  return {
    promptTokens: input.promptTokens,
    estimate: input.estimate,
    prefixKey: input.prefixKey,
    length: history.length,
    lastKey: history.length ? itemKey(history[history.length - 1]) : undefined,
  };
}

/**
 * How much the estimate under-counted at the anchor, clamped to 1–1.5: an
 * over-estimating tokenizer keeps its margin. 1 without a usable anchor.
 */
export function anchorRatio(anchor: UsageAnchor | undefined): number {
  if (!anchor || anchor.promptTokens <= 0 || anchor.estimate <= 0) {
    return 1;
  }
  return Math.min(
    Math.max(anchor.promptTokens / anchor.estimate, 1),
    MAX_ANCHOR_RATIO,
  );
}

/**
 * The tokens the next request will use: the anchor's measured count plus
 * what was added since, scaled up by how much the estimate under-counted at
 * the anchor (Qwen's provider count runs 15–25% above cn's estimate). The
 * scale never shrinks the added part, so an over-estimating tokenizer keeps
 * its margin. When the prefix changed, the history no longer extends the
 * anchored one (a compaction, rewind or edit) or the estimate shrank, the
 * measured count no longer applies: the estimate is scaled by the anchor's
 * ratio instead, since the first request after a compaction is the one that
 * must not under-count.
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
  if (
    anchor.length > 0 &&
    itemKey(now.history[anchor.length - 1]) !== anchor.lastKey
  ) {
    return estimated;
  }
  return {
    tokens:
      anchor.promptTokens + Math.ceil((now.estimate - anchor.estimate) * ratio),
    source: TokenSource.Anchored,
  };
}
