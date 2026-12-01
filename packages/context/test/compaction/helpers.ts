import type { JournalSourceItem } from "../../src/index.js";

export const user = (content: string): JournalSourceItem => ({
  message: { role: "user", content },
});

export const reply = (content: string): JournalSourceItem => ({
  message: { role: "assistant", content },
});

/** An assistant step with one tool call, its result kept on the item (cn) */
export const step = (
  name: string,
  args: Record<string, unknown>,
  output: string,
  status = "done",
): JournalSourceItem => ({
  message: {
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id: `call-${name}`,
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  },
  toolCallStates: [
    {
      toolCallId: `call-${name}`,
      status,
      toolCall: { function: { name, arguments: JSON.stringify(args) } },
      output: [{ name, content: output }],
    },
  ],
});

/** A separate tool result item (the OpenAI message shape) */
export const toolResult = (content: string): JournalSourceItem => ({
  message: { role: "tool", content, toolCallId: "call" },
});

export const checkpoint = (summary: string): JournalSourceItem => ({
  message: { role: "assistant", content: summary },
  conversationSummary: summary,
});

/** One token per character of content, so tests can reason in sizes */
export const count = (item: JournalSourceItem): number =>
  (typeof item.message.content === "string" ? item.message.content.length : 0) +
  (item.toolCallStates ?? []).reduce(
    (sum, s) =>
      sum + (s.output ?? []).reduce((n, o) => n + (o.content?.length ?? 0), 0),
    0,
  );
