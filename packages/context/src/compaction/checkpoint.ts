import { type JournalSourceItem, settledLength } from "../items.js";
import { itemKey } from "./keys.js";
import type { CompactionPolicy } from "./policy.js";

/** The verbatim tail kept after a cut, as a share of the threshold */
export const TAIL_RATIO = 0.2;

export function tailBudget(policy: CompactionPolicy): number {
  return Math.max(0, Math.floor(TAIL_RATIO * policy.threshold));
}

/** Whether an item is an earlier checkpoint (or a legacy summary) */
export function isCheckpoint(item: JournalSourceItem): boolean {
  return !!item.conversationSummary;
}

export interface CutOptions {
  /** Tokens the verbatim tail may hold */
  tailTokens: number;
  /** The host's token count for one item */
  count: (item: JournalSourceItem) => number;
  /** Items that may be summarized; defaults to `settledLength(items)` */
  settled?: number;
  /** The host's own rule for where the tail may start, on top of these */
  canCutAt?: (index: number) => boolean;
}

/**
 * Where to cut: items before the index are summarized, the rest are kept
 * verbatim. The cut is a message boundary that never separates a tool
 * call's result from its call (a `tool` item stays with the assistant item
 * before it), never lies past the settled items (a step still running stays
 * whole), always keeps the newest item, and comes after the last earlier
 * checkpoint, which is summarized again rather than kept. `canCutAt` can
 * rule out more boundaries. Of the allowed cuts, the one keeping the longest
 * tail within `tailTokens`; if none fits, the one keeping the shortest tail.
 * Undefined when there is nothing new to summarize.
 */
export function planCut(
  items: JournalSourceItem[],
  options: CutOptions,
): number | undefined {
  const settled = Math.min(
    options.settled ?? settledLength(items),
    items.length,
  );
  let lastCheckpoint = -1;
  for (let i = settled - 1; i >= 0; i--) {
    if (isCheckpoint(items[i])) {
      lastCheckpoint = i;
      break;
    }
  }
  // At least one item that isn't the earlier checkpoint is summarized
  const first = lastCheckpoint + 2;
  const tail: number[] = new Array(items.length + 1).fill(0);
  for (let i = items.length - 1; i >= 0; i--) {
    tail[i] = tail[i + 1] + options.count(items[i]);
  }
  let fitting: number | undefined;
  let shortest: number | undefined;
  // The newest item always stays verbatim, so the tail is never empty
  const last = Math.min(settled, items.length - 1);
  for (let i = Math.max(first, 1); i <= last; i++) {
    const role = items[i].message.role;
    if (
      role === "tool" ||
      role === "system" ||
      (options.canCutAt && !options.canCutAt(i))
    ) {
      continue;
    }
    shortest = i;
    if (fitting === undefined && tail[i] <= options.tailTokens) {
      fitting = i;
    }
  }
  return fitting ?? shortest;
}

/** A summary being made (or made) for a cut, checked again at commit */
export interface PreparedCheckpoint {
  cutIndex: number;
  /** Keys of the first item and of the last summarized one */
  firstKey: string;
  cutKey: string;
  prefixKey: string;
  /** The input tokens when it was prepared */
  tokens: number;
  summary?: string;
}

export function prepareCheckpoint(
  items: JournalSourceItem[],
  cutIndex: number,
  prefixKey: string,
  tokens: number,
): PreparedCheckpoint {
  if (cutIndex < 1 || cutIndex > items.length) {
    throw new RangeError(
      `Cut ${cutIndex} is outside a history of ${items.length} items`,
    );
  }
  return {
    cutIndex,
    firstKey: itemKey(items[0]),
    cutKey: itemKey(items[cutIndex - 1]),
    prefixKey,
    tokens,
  };
}

/**
 * Whether a preparation still describes this history: the same prefix, and
 * the summarized items unchanged at both ends. A rewind, an edit, a cleared
 * session or a mode, model or config switch makes it stale. Items after the
 * cut may have changed or grown: they are kept verbatim.
 */
export function isPreparedValid(
  prepared: PreparedCheckpoint,
  items: JournalSourceItem[],
  prefixKey: string,
): boolean {
  return (
    prepared.prefixKey === prefixKey &&
    items.length >= prepared.cutIndex &&
    itemKey(items[0]) === prepared.firstKey &&
    itemKey(items[prepared.cutIndex - 1]) === prepared.cutKey
  );
}

/** The history after a commit: the checkpoint, then the verbatim tail */
export function applyCheckpoint<T extends JournalSourceItem>(
  items: T[],
  prepared: PreparedCheckpoint,
  checkpoint: T,
): T[] {
  return [checkpoint, ...items.slice(prepared.cutIndex)];
}
