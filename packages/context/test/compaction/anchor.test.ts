import { describe, expect, it } from "vitest";

import { anchoredTokens, makeAnchor, TokenSource } from "../../src/index.js";

import { reply, user } from "./helpers.js";

const history = [user("rename the field"), reply("done")];

describe("anchoredTokens", () => {
  const anchor = makeAnchor({
    promptTokens: 12_000,
    estimate: 10_000,
    prefixKey: "p1",
    history,
  });

  it("adds what was estimated since the anchor, scaled by how much the estimate under-counted", () => {
    const now = {
      estimate: 11_000,
      prefixKey: "p1",
      history: [...history, user("next")],
    };
    // 12,000 measured + 1,000 estimated × 1.2
    expect(anchoredTokens(anchor, now)).toEqual({
      tokens: 13_200,
      source: TokenSource.Anchored,
    });
  });

  it("caps the scale at 1.5 and never scales the added part down", () => {
    const high = makeAnchor({
      promptTokens: 30_000,
      estimate: 10_000,
      prefixKey: "p1",
      history,
    });
    const low = makeAnchor({
      promptTokens: 8_000,
      estimate: 10_000,
      prefixKey: "p1",
      history,
    });
    const now = { estimate: 12_000, prefixKey: "p1", history };
    expect(anchoredTokens(high, now).tokens).toBe(33_000);
    // A provider that counts less than the estimate: the measured total
    // stands, and the added part keeps its estimated size
    expect(anchoredTokens(low, now).tokens).toBe(10_000);
  });

  it("falls back to the estimate when the anchor no longer describes the request", () => {
    const estimated = (now: Parameters<typeof anchoredTokens>[1]) =>
      expect(anchoredTokens(anchor, now)).toEqual({
        tokens: now.estimate,
        source: TokenSource.Estimated,
      });
    // The system prompt or tools changed
    estimated({ estimate: 11_000, prefixKey: "p2", history });
    // A compaction or rewind shortened the history
    estimated({
      estimate: 11_000,
      prefixKey: "p1",
      history: history.slice(0, 1),
    });
    // An edit replaced the last anchored item
    estimated({
      estimate: 11_000,
      prefixKey: "p1",
      history: [history[0], reply("other")],
    });
    // The estimate shrank
    estimated({ estimate: 9_000, prefixKey: "p1", history });
    expect(
      anchoredTokens(undefined, { estimate: 5, prefixKey: "p1", history })
        .source,
    ).toBe(TokenSource.Estimated);
  });
});
