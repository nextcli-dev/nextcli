import type { JournalSourceItem } from "../items.js";

export interface OmitOptions {
  /** Items with tool output to leave whole, counted from the newest */
  keepNewest: number;
  /** The text that replaces an output, given the item's index */
  pointer: (index: number) => string;
}

function hasOutput(item: JournalSourceItem): boolean {
  return (
    item.message.role === "tool" ||
    !!item.toolCallStates?.some((s) => s.output?.some((o) => o.content))
  );
}

/**
 * Copies of the items with older tool outputs replaced by a pointer, e.g.
 * `[omitted, see ReadHistory #12]`: the first thing to try when the provider
 * rejects a summary request as too long (its count can exceed the host's
 * estimate). It accepts a cache miss, since the request no longer matches
 * the conversation's prefix. Tool results stay where they were, so every
 * call still has its result. The inputs are not changed.
 */
export function omitToolOutputs<T extends JournalSourceItem>(
  items: T[],
  options: OmitOptions,
): T[] {
  const withOutput = items
    .map((item, index) => (hasOutput(item) ? index : -1))
    .filter((index) => index >= 0);
  const omit = new Set(
    withOutput.slice(0, Math.max(0, withOutput.length - options.keepNewest)),
  );
  return items.map((item, index) => {
    if (!omit.has(index)) {
      return item;
    }
    const pointer = options.pointer(index);
    if (item.message.role === "tool") {
      return { ...item, message: { ...item.message, content: pointer } };
    }
    return {
      ...item,
      toolCallStates: item.toolCallStates?.map((s) =>
        s.output?.length
          ? { ...s, output: [{ ...s.output[0], content: pointer }] }
          : s,
      ),
    };
  });
}
