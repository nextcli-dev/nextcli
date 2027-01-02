import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import type { ModelConfig } from "@nextcli/config-yaml";

import { autoCompactThreshold } from "../compaction.js";
import type { Prefix } from "../stream/turnPrefix.js";
import { countChatHistoryTokens } from "../util/tokenizer.js";

import { prefixTokens } from "./snapshot.js";

export interface ContextUsage {
  used: number;
  window: number;
  percentage: number;
  nearThreshold: boolean;
}

/** The status bar estimate, including the prompt and tools for the next request. */
export function contextUsage(
  model: ModelConfig,
  history: ChatHistoryItem[],
  { systemMessage, tools }: Prefix,
): ContextUsage {
  const used =
    prefixTokens(systemMessage, tools) + countChatHistoryTokens(history, model);
  const { contextLimit, compactionThreshold, prepareAt } =
    autoCompactThreshold(model);
  return {
    used,
    window: contextLimit,
    percentage:
      contextLimit > 0
        ? Math.min(100, Math.round((used / contextLimit) * 100))
        : 0,
    nearThreshold: compactionThreshold > 0 && used >= prepareAt,
  };
}
