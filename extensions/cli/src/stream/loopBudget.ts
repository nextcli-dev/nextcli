import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import type { ModelConfig } from "@nextcli/config-yaml";

import { countTotalInputTokens } from "../util/tokenizer.js";

import { AgentLoopBudget } from "./agentLoopLimits.js";
import type { ChildRun } from "./runHistory.js";
import { estimateFinalCallCost } from "./streamChatResponse.helpers.js";

/**
 * The limits of one loop. The final answer must still fit under --max-cost,
 * with room to be written. A subagent's calls count against the run that
 * started it, a summary's against the run whose history it compacts.
 */
export function loopBudget(
  model: ModelConfig,
  history: () => ChatHistoryItem[],
  run: { isCompacting: boolean; child?: ChildRun; compacts?: AgentLoopBudget },
): AgentLoopBudget {
  const countTokens = () =>
    countTotalInputTokens({ chatHistory: history(), model });
  return new AgentLoopBudget(
    () => estimateFinalCallCost(model, countTokens()),
    !run.isCompacting,
    run.child,
    { compacts: run.compacts, countTokens },
  );
}
