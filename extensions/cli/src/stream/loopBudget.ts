import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import type { ModelConfig } from "@nextcli/config-yaml";

import { countTotalInputTokens } from "../util/tokenizer.js";

import { AgentLoopBudget } from "./agentLoopLimits.js";
import type { ChildRun } from "./runHistory.js";
import { estimateFinalCallCost } from "./streamChatResponse.helpers.js";
import { summaryCallSize, type SummaryRequest } from "./summaryResponse.js";

/**
 * The limits of one loop, with its calls priced for its model: the final
 * answer must still fit under --max-cost, with room to be written. A summary
 * is held at its own size, not at the last call's of the run it compacts,
 * which wrote less.
 */
export function loopBudget(
  model: ModelConfig,
  history: () => ChatHistoryItem[],
  run: {
    isCompacting: boolean;
    child?: ChildRun;
    summary?: SummaryRequest;
    /** The run a wake-up goes on with */
    continues?: AgentLoopBudget;
  },
): AgentLoopBudget {
  const { isCompacting, child, summary, continues } = run;
  const nextCall = () => {
    const tokens = countTotalInputTokens({ chatHistory: history(), model });
    return { tokens, cost: estimateFinalCallCost(model, tokens) };
  };
  return new AgentLoopBudget(() => nextCall().cost, !isCompacting, child, {
    compacts: summary?.runBudget,
    continues,
    firstCall: isCompacting
      ? () =>
          summaryCallSize(model, {
            chatHistory: history(),
            systemMessage: summary?.systemMessage,
            tools: summary?.tools,
          })
      : nextCall,
  });
}
