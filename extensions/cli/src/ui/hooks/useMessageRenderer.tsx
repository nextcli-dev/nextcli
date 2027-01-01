import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { isSubagentReports } from "@nextcli/subagent";
import React, { useCallback } from "react";

import {
  MemoizedMessage,
  isReasoningShown,
} from "../components/MemoizedMessage.js";
import { SubagentReports } from "../subagents/SubagentReports.js";

/** Background subagents' reports: not the user's words, and shown apart */
const isReports = ({ message }: ChatHistoryItem) =>
  message.role === "user" &&
  typeof message.content === "string" &&
  isSubagentReports(message.content);

export function useMessageRenderer() {
  const renderMessage = useCallback(
    (item: ChatHistoryItem, index: number, allMessages?: ChatHistoryItem[]) => {
      // Generate a unique key by combining message role, content hash, and timestamp
      // This provides a stable identifier that won't change during re-renders
      const messageContent =
        typeof item.message.content === "string"
          ? item.message.content
          : JSON.stringify(item.message.content);

      const toolCallsKey = item.toolCallStates
        ? item.toolCallStates.map((tc) => tc.toolCallId).join("-")
        : "";

      // Check if this is a continuation of the previous message (same role)
      const previousMessage =
        allMessages && index > 0 ? allMessages[index - 1] : null;
      const isContinuation =
        previousMessage?.message.role === item.message.role &&
        !isReports(previousMessage);

      const uniqueKey = `${item.message.role}-${messageContent.slice(0, 50)}-${toolCallsKey}-${index}`;

      if (isReports(item)) {
        return <SubagentReports key={uniqueKey} text={messageContent} />;
      }

      return (
        <MemoizedMessage
          key={uniqueKey}
          item={item}
          index={index}
          hideBullet={isContinuation}
          showReasoning={isReasoningShown()}
        />
      );
    },
    [],
  );

  return { renderMessage };
}
