import type { SubagentUsage } from "../stream/streamChatResponse.types.js";

import type { SubagentStatus } from "./result.js";

/** One finished subagent run, for the cost line and the run's usage */
export interface SubagentRunUsage extends SubagentUsage {
  name: string;
  toolCallId: string;
  parentSessionId: string;
  status: SubagentStatus;
}

// The subagents this process ran: a -p run's, or the terminal UI's
const runs: SubagentRunUsage[] = [];

export function recordSubagentRun(run: SubagentRunUsage): void {
  runs.push(run);
}

/** The subagents run in this process, oldest first */
export function subagentRuns(): readonly SubagentRunUsage[] {
  return runs;
}

/** What the subagents of a session cost, in US dollars, in this process */
export function subagentCost(parentSessionId: string): number {
  return runs
    .filter((run) => run.parentSessionId === parentSessionId)
    .reduce((total, run) => total + run.cost, 0);
}

/** For tests */
export function forgetSubagentRuns(): void {
  runs.length = 0;
}
