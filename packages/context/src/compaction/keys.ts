import type { JournalSourceItem } from "../items.js";

/**
 * cyrb53: a fast 53-bit string hash with no Node dependency. These keys only
 * tell whether an item changed between preparing a checkpoint and committing
 * it; nothing is stored or trusted on them.
 */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * A key for what the model sees of an item: role, content, tool calls with
 * their status and output, reasoning and summary. Any change to those
 * changes the key.
 */
export function itemKey(item: JournalSourceItem): string {
  const { message } = item;
  return hashText(
    JSON.stringify([
      message.role,
      message.content ?? null,
      message.toolCallId ?? null,
      (message.toolCalls ?? []).map((c) => [
        c.id,
        c.function?.name,
        c.function?.arguments,
      ]),
      (item.toolCallStates ?? []).map((s) => [
        s.toolCallId,
        s.status,
        (s.output ?? []).map((o) => o.content ?? ""),
      ]),
      (item.contextItems ?? []).map((c) => c.content ?? ""),
      item.reasoning?.text ?? null,
      item.conversationSummary ?? null,
    ]),
  );
}

/** A key for the first `length` items: any change to any of them changes it */
export function historyKey(items: JournalSourceItem[], length: number): string {
  return hashText(items.slice(0, length).map(itemKey).join("\n"));
}
