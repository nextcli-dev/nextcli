import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { contentText } from "@nextcli/context";
import {
  isSubagentReports,
  isSubagentsLost,
  isSubagentsStillRunning,
} from "@nextcli/subagent";

import { isWrapUpMessage } from "./agentLoopLimits.js";
import {
  COMPACTION_NEXT_PROMPT,
  EMPTY_ANSWER_PROMPT,
} from "./turnContinuation.js";

/** Whether a user message is one cn writes itself, not a person's */
export function isHostMessage(text: string): boolean {
  return (
    text === COMPACTION_NEXT_PROMPT ||
    text === EMPTY_ANSWER_PROMPT ||
    isWrapUpMessage(text) ||
    isSubagentReports(text) ||
    isSubagentsStillRunning(text) ||
    isSubagentsLost(text)
  );
}

/** Whether a history item is a message a person wrote */
export function isPersonsMessage(item: ChatHistoryItem): boolean {
  return (
    item.message.role === "user" &&
    !isHostMessage(contentText(item.message.content))
  );
}
