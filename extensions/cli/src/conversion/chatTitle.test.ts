import type { ModelConfig } from "@nextcli/config-yaml";
import { describe, expect, it } from "vitest";

import { describeChatTitle } from "./chatTitle.js";

describe("describeChatTitle", () => {
  it("asks for a short title and strips quotes and code", async () => {
    let sent: { messages?: { content?: string }[]; max_tokens?: number } = {};
    const llmApi = {
      chatCompletionNonStream: async (body: typeof sent) => {
        sent = body;
        return { choices: [{ message: { content: '"Fix the parser"' } }] };
      },
    };
    const title = await describeChatTitle(
      llmApi as never,
      { model: "test-model" } as ModelConfig,
      "```js\nconst x = 1;\n```\nThe parser drops the last token",
    );
    expect(sent.max_tokens).toBe(16);
    expect(sent.messages?.[0]?.content).toContain("3-4 words");
    expect(sent.messages?.[0]?.content).toContain(
      "The parser drops the last token",
    );
    expect(sent.messages?.[0]?.content).not.toContain("const x = 1");
    expect(title).toBe("Fix the parser");
  });

  it("returns undefined when the model call fails", async () => {
    const title = await describeChatTitle(
      {
        chatCompletionNonStream: async () => {
          throw new Error("offline");
        },
      } as never,
      { model: "test-model" } as ModelConfig,
      "hello",
    );
    expect(title).toBeUndefined();
  });
});
