import { describe, expect, it } from "vitest";

import {
  anchoredTokens,
  anchorRatio,
  makeAnchor,
  TokenSource,
} from "../../src/index.js";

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

  it("scales the estimate by the anchor's ratio when the anchor no longer describes the request", () => {
    const estimated = (now: Parameters<typeof anchoredTokens>[1]) =>
      expect(anchoredTokens(anchor, now)).toEqual({
        // 1.2 measured over estimated at the anchor
        tokens: Math.ceil(now.estimate * 1.2),
        source: TokenSource.Estimated,
      });
    // The system prompt or tools changed
    estimated({ estimate: 11_000, prefixKey: "p2", history });
    // A compaction or rewind shortened the history: the first request after
    // a compaction must not under-count
    estimated({
      estimate: 4_000,
      prefixKey: "p1",
      history: history.slice(0, 1),
    });
    // An edit replaced the last anchored item
    estimated({
      estimate: 11_000,
      prefixKey: "p1",
      history: [history[0], reply("other")],
    });
    // A checkpoint replaced the first item only: the same length and the
    // same last item, and a larger estimate
    estimated({
      estimate: 11_000,
      prefixKey: "p1",
      history: [user("[Checkpoint] summary"), history[1]],
    });
    // The estimate shrank
    estimated({ estimate: 9_000, prefixKey: "p1", history });
  });

  it("uses the plain estimate without a usable anchor", () => {
    const now = { estimate: 5_000, prefixKey: "p1", history };
    expect(anchoredTokens(undefined, now)).toEqual({
      tokens: 5_000,
      source: TokenSource.Estimated,
    });
    const empty = makeAnchor({
      promptTokens: 0,
      estimate: 10_000,
      prefixKey: "p1",
      history,
    });
    expect(anchoredTokens(empty, now).tokens).toBe(5_000);
    expect(anchorRatio(undefined)).toBe(1);
    expect(anchorRatio(empty)).toBe(1);
  });
});
