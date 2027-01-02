import { describe, expect, it } from "vitest";

import {
  compactionPolicy,
  decide,
  type DecideInput,
  DecisionKind,
  DecisionReason,
  FAILURE_COOLDOWN_CALLS,
  initialEngineState,
  MAX_FAILED_COMPACTIONS_PER_TURN,
  onCall,
  onCompacted,
  onFailed,
  onUserTurn,
  Preparation,
  type EngineState,
} from "../../src/index.js";

// threshold 32,616, prepareAt 22,832, minFold 6,524, waitAt 40,116. Too small
// a window to prepare beside a run's calls: as if it weren't, so the numbers
// stay easy to read; "on a small window" below has it as it is
const small = compactionPolicy({ window: 64_000, outputReserve: 16_384 });
const policy = { ...small, background: true };
const input = (
  tokens: number,
  preparation = Preparation.None,
  canPrepare = true,
  // Enough to fold, unless a test says otherwise
  foldable = 20_000,
): DecideInput => ({
  tokens,
  foldable,
  policy,
  preparation,
  canPrepare,
});

describe("decide", () => {
  const fresh = initialEngineState();

  it("does nothing below prepareAt", () => {
    expect(decide(fresh, input(22_831))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.Below,
    });
  });

  it("prepares from prepareAt, once, and only when the budget allows it", () => {
    expect(decide(fresh, input(22_832)).kind).toBe(DecisionKind.Prepare);
    expect(decide(fresh, input(30_000, Preparation.Running))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.Prepared,
    });
    expect(decide(fresh, input(30_000, Preparation.None, false))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.NoBudget,
    });
  });

  it("commits a ready preparation at the threshold", () => {
    expect(decide(fresh, input(32_616, Preparation.Ready))).toEqual({
      kind: DecisionKind.CommitPrepared,
      reason: DecisionReason.Over,
    });
  });

  it("sends the request while a summary is prepared, and awaits it only from waitAt", () => {
    expect(decide(fresh, input(32_616, Preparation.Running))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.Prepared,
    });
    expect(decide(fresh, input(40_115, Preparation.Running)).kind).toBe(
      DecisionKind.None,
    );
    expect(decide(fresh, input(40_116, Preparation.Running))).toEqual({
      kind: DecisionKind.CommitPrepared,
      reason: DecisionReason.Over,
    });
  });

  it("starts a summary past the threshold while the request fits under waitAt, and compacts now from there", () => {
    expect(decide(fresh, input(32_616))).toEqual({
      kind: DecisionKind.Prepare,
      reason: DecisionReason.Over,
    });
    expect(decide(fresh, input(40_116))).toEqual({
      kind: DecisionKind.Compact,
      reason: DecisionReason.Over,
    });
    // The budget check guards background calls, not a needed compaction
    expect(decide(fresh, input(32_616, Preparation.None, false))).toEqual({
      kind: DecisionKind.Compact,
      reason: DecisionReason.Over,
    });
  });

  describe("on a small window", () => {
    const at = (
      tokens: number,
      preparation = Preparation.None,
      extra: Partial<DecideInput> = {},
    ) =>
      decide(fresh, { ...input(tokens, preparation), policy: small, ...extra });

    it("starts no summary beside the run's calls, and compacts once a request reaches waitAt", () => {
      const waits = {
        kind: DecisionKind.None,
        reason: DecisionReason.NoHeadStart,
      };
      expect(small.background).toBe(false);
      expect(at(22_832)).toEqual(waits);
      expect(at(32_616)).toEqual(waits);
      // Nor does a run without budget for a background call compact earlier
      expect(at(32_616, Preparation.None, { canPrepare: false })).toEqual(
        waits,
      );
      expect(at(40_115)).toEqual(waits);
      expect(at(40_116).kind).toBe(DecisionKind.Compact);
    });

    it("prepares one between messages, and commits it as any window does", () => {
      const idle = { idle: true };
      // Not for a short conversation: it has to reach prepareAt as well
      expect(at(22_831, Preparation.None, idle)).toEqual({
        kind: DecisionKind.None,
        reason: DecisionReason.Below,
      });
      expect(at(22_832, Preparation.None, idle).kind).toBe(
        DecisionKind.Prepare,
      );
      expect(at(32_616, Preparation.None, idle).kind).toBe(
        DecisionKind.Prepare,
      );
      expect(at(32_616, Preparation.Ready).kind).toBe(
        DecisionKind.CommitPrepared,
      );
      expect(at(32_616, Preparation.Running).kind).toBe(DecisionKind.None);
      expect(at(40_116, Preparation.Running).kind).toBe(
        DecisionKind.CommitPrepared,
      );
    });

    it("compacts now when the provider refused the request", () => {
      expect(at(32_616, Preparation.None, { forced: true }).kind).toBe(
        DecisionKind.Compact,
      );
    });
  });

  it("blocks when the policy leaves no room for input", () => {
    const invalid = compactionPolicy({ window: 8_000, outputReserve: 8_000 });
    expect(decide(fresh, { ...input(10), policy: invalid })).toEqual({
      kind: DecisionKind.Blocked,
      reason: DecisionReason.InvalidPolicy,
    });
  });

  it("makes no summary that can't free minFold, and compacts in the same turn once a newer step makes enough foldable", () => {
    // A fold just made kept only the newest step: nothing else to fold
    expect(decide(fresh, input(36_000, Preparation.None, true, 0))).toEqual({
      kind: DecisionKind.Blocked,
      reason: DecisionReason.NoProgress,
    });
    expect(decide(fresh, input(30_000, Preparation.None, true, 6_523))).toEqual(
      {
        kind: DecisionKind.None,
        reason: DecisionReason.NoProgress,
      },
    );
    // The next step came: the large output before it can be folded now
    expect(
      decide(fresh, input(66_000, Preparation.None, true, 30_000)),
    ).toEqual({
      kind: DecisionKind.Compact,
      reason: DecisionReason.Over,
    });
    expect(
      decide(fresh, input(30_000, Preparation.None, true, 6_524)).kind,
    ).toBe(DecisionKind.Prepare);
  });

  it("folds whatever helps when the provider refused the request, and doesn't defer it", () => {
    const forced = (
      tokens: number,
      preparation: Preparation,
      foldable = 1,
    ) => ({
      ...input(tokens, preparation, true, foldable),
      forced: true,
    });
    expect(decide(fresh, forced(32_616, Preparation.None)).kind).toBe(
      DecisionKind.Compact,
    );
    expect(decide(fresh, forced(32_616, Preparation.Running)).kind).toBe(
      DecisionKind.CommitPrepared,
    );
    expect(decide(fresh, forced(32_616, Preparation.None, 0))).toEqual({
      kind: DecisionKind.Blocked,
      reason: DecisionReason.NoProgress,
    });
  });

  it("counts failed compactions toward the turn's limit, not successful ones, and a new user message resets it", () => {
    let state: EngineState = fresh;
    for (let i = 0; i < 2 * MAX_FAILED_COMPACTIONS_PER_TURN; i++) {
      expect(decide(state, input(50_000)).kind).toBe(DecisionKind.Compact);
      state = onCompacted(state);
    }
    for (let i = 0; i < MAX_FAILED_COMPACTIONS_PER_TURN; i++) {
      state = onFailed(state);
    }
    for (let i = 0; i < FAILURE_COOLDOWN_CALLS; i++) {
      state = onCall(state);
    }
    expect(decide(state, input(50_000))).toEqual({
      kind: DecisionKind.Blocked,
      reason: DecisionReason.TurnLimit,
    });
    // Below the threshold the limit only stops preparing
    expect(decide(state, input(27_000))).toEqual({
      kind: DecisionKind.None,
      reason: DecisionReason.TurnLimit,
    });
    expect(decide(onUserTurn(state), input(50_000)).kind).toBe(
      DecisionKind.Compact,
    );
  });

  it("waits three calls after a failure before compacting again, and a compaction ends the wait", () => {
    let state = onFailed(fresh);
    expect(state.turnFailures).toBe(1);
    for (let i = 0; i < FAILURE_COOLDOWN_CALLS; i++) {
      expect(decide(state, input(50_000))).toEqual({
        kind: DecisionKind.Blocked,
        reason: DecisionReason.Cooldown,
      });
      state = onCall(state);
    }
    expect(decide(state, input(50_000)).kind).toBe(DecisionKind.Compact);
    expect(onCompacted(onFailed(fresh)).cooldown).toBe(0);
  });

  it("never changes the state it is given", () => {
    const state = initialEngineState();
    onFailed(state);
    onCompacted(state);
    onCall(onFailed(state));
    expect(state).toEqual(initialEngineState());
  });
});
