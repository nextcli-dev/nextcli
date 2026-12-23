import type { ToolCallState, ToolStatus } from "@nextcli/chat-contracts";

import { services } from "../services/index.js";

import type { SubagentRun } from "./agentLoopLimits.js";

/**
 * A subagent's run. It keeps its own history and system prompt, and writes
 * nothing to the main session's history service. Its calls count against
 * the limits of the run that started it.
 */
export interface ChildRun extends SubagentRun {
  /** The child's system prompt, sent in place of the session's */
  systemMessage: string;
}

/**
 * The main session's history service, unless the run keeps its own history:
 * a subagent, or a summary request, which is sent as it was fitted
 */
export function sessionHistory(ownHistory = false) {
  if (ownHistory) return undefined;
  const chatHistorySvc = services.chatHistory;
  return typeof chatHistorySvc?.isReady === "function" &&
    chatHistorySvc.isReady()
    ? chatHistorySvc
    : undefined;
}

/** Records a tool call's status, and its output when given */
export type ToolResultWriter = (
  toolCallId: string,
  status: ToolStatus,
  output?: string,
) => void;

/** The main session's history service, which the UI shows */
export const writeToSession: ToolResultWriter = (
  toolCallId,
  status,
  output,
) => {
  try {
    if (output === undefined) {
      services.chatHistory.updateToolStatus(toolCallId, status);
    } else {
      services.chatHistory.addToolResult(toolCallId, output, status);
    }
  } catch {}
};

/** A step kept outside the history service: a subagent's own */
export function writeToStep(toolCallStates: ToolCallState[]): ToolResultWriter {
  return (toolCallId, status, output) => {
    const toolState = toolCallStates.find((ts) => ts.toolCallId === toolCallId);
    if (!toolState) return;
    toolState.status = status;
    if (output !== undefined) {
      toolState.output = [
        {
          content: output,
          name: "Tool Result",
          description: "Tool execution result",
        },
      ];
    }
  };
}
