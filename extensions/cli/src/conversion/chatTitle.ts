import type { ModelConfig } from "@nextcli/config-yaml";
import type { BaseLlmApi } from "@nextcli/openai-adapters";
import {
  removeCodeBlocksAndTrim,
  removeQuotesAndEscapes,
  titleMaxTokens,
  titlePrompt,
} from "@nextcli/tool-logic";

import { convertFromUnifiedHistory } from "./messageConversion.js";

export async function describeChatTitle(
  llmApi: BaseLlmApi,
  modelConfig: ModelConfig,
  message: string,
): Promise<string | undefined> {
  if (!titlePrompt) {
    return undefined;
  }
  message = removeCodeBlocksAndTrim(message);
  if (!message) {
    return undefined;
  }
  try {
    const openaiMessages = convertFromUnifiedHistory([
      {
        message: { role: "user", content: titlePrompt + message },
        contextItems: [],
      },
    ]);
    const titleResponse = await llmApi.chatCompletionNonStream(
      {
        model: modelConfig.model,
        messages: openaiMessages,
        max_tokens: titleMaxTokens,
        stream: false,
      },
      new AbortController().signal,
    );
    const content = titleResponse.choices?.[0]?.message?.content;
    if (typeof content === "string" && content) {
      return removeQuotesAndEscapes(content);
    }
    return undefined;
  } catch {
    return undefined;
  }
}
