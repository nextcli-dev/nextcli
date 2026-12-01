/**
 * The parts of a chat history item the package reads. Structural, so the
 * package needs no core types: both hosts' items (core's ChatHistoryItem)
 * match it. Node-free: the root entry, which the VS Code webview imports,
 * uses it too.
 */
export interface JournalSourceItem {
  message: {
    role: string;
    content?: unknown;
    toolCalls?: {
      id?: string;
      function?: { name?: string; arguments?: string };
    }[];
    toolCallId?: string;
  };
  contextItems?: { name?: string; content?: string }[];
  toolCallStates?: {
    toolCallId?: string;
    status?: string;
    toolCall?: { function?: { name?: string; arguments?: string } };
    output?: { name?: string; content?: string }[];
  }[];
  reasoning?: { text?: string };
  conversationSummary?: string;
}

const UNFINISHED = new Set(["generating", "generated", "calling"]);

/** A message's text parts joined; each image is "[image]" */
export function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) =>
      part?.type === "text" && typeof part.text === "string"
        ? part.text
        : part?.type === "imageUrl"
          ? "[image]"
          : "",
    )
    .join("");
}

/**
 * How many items of a history are settled. Everything before the last user
 * message is; from it on, items up to the first with a tool call still
 * `generating`, `generated` (awaiting approval) or `calling`. Decided per
 * turn, not per item: VS Code saves a finished call's tool item while its
 * sibling calls still run.
 */
export function settledLength(history: JournalSourceItem[]): number {
  let start = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].message.role === "user") {
      start = i;
      break;
    }
  }
  for (let i = start; i < history.length; i++) {
    if (history[i].toolCallStates?.some((s) => UNFINISHED.has(s.status!))) {
      return i;
    }
  }
  return history.length;
}
