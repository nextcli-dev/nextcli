import {
  calculateRequestCost,
  getAdjustedTokenCountFromModel,
  isRecommendedAgentModel,
  PROVIDER_TOOL_SUPPORT,
} from "@nextcli/llm-info";
import { describe, expect, it } from "vitest";

describe("shared model pricing", () => {
  it("bills cached prompt tokens at the configured cache rate", () => {
    const priced = calculateRequestCost(
      "openai",
      "configured",
      {
        promptTokens: 1_000_000,
        completionTokens: 2_000_000,
        promptTokensDetails: { cachedTokens: 1_000_000, cacheWriteTokens: 0 },
      },
      { pricing: { input: 3, output: 15, cacheRead: 0.3 } },
    );
    expect(priced?.priced).toBe("exact");
    expect(priced?.cost).toBeCloseTo(0.3 + 30);
  });

  it("leaves an unlisted model unpriced instead of billing $0", () => {
    const unknown = calculateRequestCost("openai", "not-a-listed-model", {
      promptTokens: 1000,
      completionTokens: 1000,
    });
    expect(unknown).toBeNull();
  });

  it("adjusts Claude, Gemini, and Mistral token counts", () => {
    expect(getAdjustedTokenCountFromModel(100, "claude-3-opus")).toBe(123);
    expect(getAdjustedTokenCountFromModel(100, "gemini-pro")).toBe(118);
    expect(getAdjustedTokenCountFromModel(100, "codestral")).toBe(126);
    expect(getAdjustedTokenCountFromModel(100, "gpt-4")).toBe(100);
  });

  it("keeps the shared tool rules", () => {
    expect(PROVIDER_TOOL_SUPPORT.openai("gpt-4o")).toBe(true);
    expect(isRecommendedAgentModel("claude-sonnet-4-5")).toBe(true);
    expect(isRecommendedAgentModel("gpt-4o-mini")).toBe(false);
  });
});
