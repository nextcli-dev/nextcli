import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { subagentReports, subagentsStillRunning } from "@nextcli/subagent";

import {
  hasBackgroundSubagents,
  runningSubagents,
  stopSubagents,
  takeReports,
  waitForSubagents,
} from "../subagent/background.js";

import type { AgentLoopBudget } from "./agentLoopLimits.js";
import {
  addUserMessage,
  refreshChatHistoryFromService,
} from "./streamChatResponse.helpers.js";
import { continueAfterResponse, type TurnState } from "./turnContinuation.js";

/** One run of the agent loop, as the steps between its model calls see it */
interface Run extends TurnState {
  /**
   * A subagent's run or a summary request. Only the main session's run has
   * background subagents.
   */
  ownHistory: boolean;
  budget: AgentLoopBudget;
  signal: AbortSignal;
}

/** Adds the reports that came to the session's history, as one message */
function addReports(chatHistory: ChatHistoryItem[]): ChatHistoryItem[] {
  const reports = takeReports();
  return reports.length > 0
    ? addUserMessage(chatHistory, subagentReports(reports))
    : chatHistory;
}

/**
 * The history a model call starts from: the session's, with the background
 * subagents' reports that came. Near a limit, the run first waits for all of
 * them, so its last call has every report. They keep their room to answer,
 * except under --max-time: the ones that still run when only the time for the
 * run's final answer is left are stopped, and report the last text they
 * finished writing.
 */
export async function historyForCall(
  chatHistory: ChatHistoryItem[],
  { ownHistory, budget, signal }: Run,
): Promise<ChatHistoryItem[]> {
  const history = refreshChatHistoryFromService(chatHistory, ownHistory);
  if (ownHistory) {
    return history;
  }
  if (runningSubagents().length > 0 && budget.atLimit()) {
    await waitForSubagents(signal, budget.waitUntil());
  }
  return addReports(history);
}

/**
 * Decides whether the loop runs again after a model response
 * (`continueAfterResponse`). A response that would end the run waits for its
 * background subagents, so the final answer comes after their reports.
 *
 * @param mustAnswer the run is a subagent's, whose answer is its report
 */
export async function continueRun(
  run: Run,
  response: Parameters<typeof continueAfterResponse>[1],
  mustAnswer: boolean,
): Promise<ReturnType<typeof continueAfterResponse>> {
  const { ownHistory, budget, signal } = run;
  if (!response.shouldContinue && !ownHistory && hasBackgroundSubagents()) {
    await waitForSubagents(signal, budget.waitUntil());
    return { continue: true, chatHistory: response.chatHistory };
  }
  return continueAfterResponse(run, response, ownHistory, mustAnswer);
}

/**
 * Ends the run. After an error, a refused call or an interrupt, some of its
 * background subagents may still run: they are stopped, and the session keeps
 * their reports.
 */
export async function endRun(
  chatHistory: ChatHistoryItem[],
  { ownHistory, budget }: Run,
): Promise<void> {
  if (!ownHistory) {
    await stopSubagents();
    addReports(chatHistory);
  }
  budget.end();
}

/** What a compacted session goes on with while background subagents run */
export function stillRunningMessage(): string | undefined {
  const running = runningSubagents();
  return running.length > 0 ? subagentsStillRunning(running) : undefined;
}
