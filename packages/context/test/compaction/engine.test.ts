import { describe, expect, it } from "vitest";

import {
  compactionPolicy,
  decide,
  DecisionKind,
  DecisionReason,
  FAILURE_COOLDOWN_CALLS,
  initialEngineState,
  MAX_COMPACTIONS_PER_TURN,
  onCall,
  onCompacted,
  onFailed,
  onUserTurn,
  Preparation,
  type EngineState,
} from "../../src/index.js";

// threshold 32,616, prepareAt 26,093
const policy = compactionPolicy({ window: 64_000, outputReserve: 16_384 });
const input = (
  tokens: number,
  preparation = Preparation.None,
  canPrepare = true,
) => ({
  tokens,
  policy,
  preparation,
  canPrepare,
});

describe("decide", () => {
  const fresh = initialEngineState();

  it("does nothing below prepareAt", () => {
    expect(decide(fresh, input(26_092))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.Below,
    });
  });

  it("prepares from prepareAt, once, and only when the budget allows it", () => {
    expect(decide(fresh, input(26_093)).kind).toBe(DecisionKind.Prepare);
    expect(decide(fresh, input(30_000, Preparation.Running))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.Prepared,
    });
    expect(decide(fresh, input(30_000, Preparation.None, false))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.NoBudget,
    });
  });

  it("commits a ready or running preparation at the threshold, and compacts without one", () => {
    expect(decide(fresh, input(32_616, Preparation.Ready)).kind).toBe(
      DecisionKind.CommitPrepared,
    );
    expect(decide(fresh, input(40_000, Preparation.Running)).kind).toBe(
      DecisionKind.CommitPrepared,
    );
    expect(decide(fresh, input(32_616)).kind).toBe(DecisionKind.Compact);
    // The budget check guards background calls, not a needed compaction
    expect(decide(fresh, input(32_616, Preparation.None, false)).kind).toBe(
      DecisionKind.Compact,
    );
  });

  it("blocks when the policy leaves no room for input", () => {
    const invalid = compactionPolicy({ window: 8_000, outputReserve: 8_000 });
    expect(decide(fresh, { ...input(10), policy: invalid })).toEqual({
      kind: DecisionKind.Blocked,
      reason: DecisionReason.InvalidPolicy,
    });
  });

  it("allows at most three compactions in a turn, and a new user message resets the count", () => {
    let state: EngineState = fresh;
    for (let i = 0; i < MAX_COMPACTIONS_PER_TURN; i++) {
      expect(decide(state, input(33_000)).kind).toBe(DecisionKind.Compact);
      state = onCompacted(state, 10_000, policy);
    }
    expect(decide(state, input(33_000))).toEqual({
      kind: DecisionKind.Blocked,
      reason: DecisionReason.TurnLimit,
    });
    // Below the threshold the limit only stops preparing
    expect(decide(state, input(27_000))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.TurnLimit,
    });
    expect(decide(onUserTurn(state), input(33_000)).kind).toBe(
      DecisionKind.Compact,
    );
  });

  it("waits three calls after a failure before compacting again", () => {
    let state = onFailed(fresh);
    expect(state.turnCompactions).toBe(1);
    for (let i = 0; i < FAILURE_COOLDOWN_CALLS; i++) {
      expect(decide(state, input(33_000))).toEqual({
        kind: DecisionKind.Blocked,
        reason: DecisionReason.Cooldown,
      });
      state = onCall(state);
    }
    expect(decide(state, input(33_000)).kind).toBe(DecisionKind.Compact);
  });

  it("stops compacting for the turn when a compaction left the input at or above prepareAt", () => {
    const stalled = onCompacted(fresh, 26_093, policy);
    expect(decide(stalled, input(33_000))).toEqual({
      kind: DecisionKind.Blocked,
      reason: DecisionReason.NoProgress,
    });
    expect(onCompacted(fresh, 26_092, policy).stalled).toBe(false);
    expect(decide(onUserTurn(stalled), input(33_000)).kind).toBe(
      DecisionKind.Compact,
    );
  });

  it("never changes the state it is given", () => {
    const state = initialEngineState();
    onFailed(state);
    onCompacted(state, 30_000, policy);
    onCall(onFailed(state));
    expect(state).toEqual(initialEngineState());
  });
});
