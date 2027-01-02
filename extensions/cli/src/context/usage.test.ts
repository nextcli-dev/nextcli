import { describe, expect, it, vi } from "vitest";

import { countChatHistoryTokens } from "../util/tokenizer.js";

import { contextUsage } from "./usage.js";

vi.mock("./snapshot.js", () => ({ prefixTokens: () => 150 }));
vi.mock("../util/tokenizer.js", () => ({ countChatHistoryTokens: vi.fn() }));
vi.mock("../compaction.js", () => ({
  autoCompactThreshold: () => ({
    contextLimit: 10_000,
    compactionThreshold: 8_000,
    prepareAt: 6_400,
  }),
}));

describe("context usage in cn serve and the status bar", () => {
  it.each([
    { history: 6_249, used: 6_399, percentage: 64, nearThreshold: false },
    { history: 6_250, used: 6_400, percentage: 64, nearThreshold: true },
    { history: 6_910, used: 7_060, percentage: 71, nearThreshold: true },
    { history: 10_000, used: 10_150, percentage: 100, nearThreshold: true },
  ])(
    "counts the prefix before checking the threshold at $used tokens",
    ({ history, ...expected }) => {
      vi.mocked(countChatHistoryTokens).mockReturnValue(history);
      const model = { name: "Test", provider: "openai", model: "gpt-4" };
      expect(
        contextUsage(model, [], { systemMessage: "sys", tools: [] }),
      ).toEqual({
        ...expected,
        window: 10_000,
      });
    },
  );
});
