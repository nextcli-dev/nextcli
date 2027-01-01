import type {
  ChatHistoryItem,
  ToolCallState,
  ToolStatus,
} from "@nextcli/chat-contracts";

import type { ToolPermissionsSource } from "../permissions/types.js";
import { services } from "../services/index.js";

import type { AgentLoopBudget, SubagentRun } from "./agentLoopLimits.js";
import type { SummaryRequest } from "./summaryResponse.js";
import type { CallEnd } from "./turnContinuation.js";

/**
 * A subagent's run. It keeps its own history and system prompt, and writes
 * nothing to the main session's history service. Its calls count against
 * the limits of the run that started it.
 */
export interface ChildRun extends SubagentRun {
  /** The child's system prompt, sent in place of the session's */
  systemMessage: string;
  /**
   * The text of the child's latest model response, set by its loop. When the
   * loop ends without an interrupt, it is the child's answer.
   */
  answer?: string;
  /**
   * How the child's last two model calls ended, newest first. Its summaries
   * and the main session's calls are not among them.
   */
  callEnds?: CallEnd[];
  /** The child's conversation as of its latest response, for its transcript */
  history?: ChatHistoryItem[];
}

/** What a run that isn't the main session's plain turn is given */
export interface RunOptions {
  /** The run is a compaction: one call, which writes the summary */
  isCompacting?: boolean;
  /** The permissions this session's tools run with; the main session's by default */
  getPermissions?: ToolPermissionsSource;
  /** A compaction's: the turn's prefix, which it was fit to, and its run */
  summary?: SummaryRequest;
  /** A subagent's run: its own history and system prompt */
  child?: ChildRun;
  /** An ended run whose limits this one goes on with: a wake-up's */
  continues?: AgentLoopBudget;
}

/**
 * Notes a model response on the child's run, with the conversation it
 * continues, and returns it. A child's loop ends at an answer, a limit's
 * final call or an interrupt, so its last response is its answer. The loop
 * adds that response and its tool results to the same history in place.
 */
export function recordChildResponse<
  T extends { content: string; finishReason?: string; outputTokens?: number },
>(response: T, child: ChildRun | undefined, chatHistory: ChatHistoryItem[]): T {
  if (child) {
    child.answer = response.content;
    child.history = chatHistory;
    const { finishReason, outputTokens } = response;
    child.callEnds = [
      { finishReason, outputTokens },
      ...(child.callEnds ?? []),
    ].slice(0, 2);
  }
  return response;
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

/**
 * Records a tool call's status, and its output when given. `progress` marks
 * output a running tool streams (Bash, Subagent): it is shown, not stored.
 */
export type ToolResultWriter = (
  toolCallId: string,
  status: ToolStatus,
  output?: string,
  progress?: boolean,
) => void;

/** The main session's history service, which the UI shows */
export const writeToSession: ToolResultWriter = (
  toolCallId,
  status,
  output,
  progress,
) => {
  try {
    if (output === undefined) {
      services.chatHistory.updateToolStatus(toolCallId, status);
    } else if (progress) {
      services.chatHistory.addToolResult(toolCallId, output, status, true);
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
