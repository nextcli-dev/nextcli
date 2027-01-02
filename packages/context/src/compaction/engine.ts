import type { CompactionPolicy } from "./policy.js";

/** At most this many failed compactions per user turn */
export const MAX_FAILED_COMPACTIONS_PER_TURN = 3;
/** Model calls to wait after a failed compaction before trying again */
export const FAILURE_COOLDOWN_CALLS = 3;

export enum Preparation {
  None = "none",
  Running = "running",
  Ready = "ready",
}

export enum DecisionKind {
  /** Nothing to do */
  None = "none",
  /** Start preparing a summary in the background */
  Prepare = "prepare",
  /**
   * Commit the preparation: a ready one, or one still running when the
   * request can't go out without it (awaited)
   */
  CommitPrepared = "commitPrepared",
  /** At the threshold with no preparation: compact now */
  Compact = "compact",
  /** At the threshold but compaction is not allowed: fit the request instead */
  Blocked = "blocked",
}

export enum DecisionReason {
  Below = "below",
  InvalidPolicy = "invalid-policy",
  TurnLimit = "turn-limit",
  Cooldown = "cooldown",
  /** Nothing the history holds now is worth a summary call */
  NoProgress = "no-progress",
  /** A preparation already exists */
  Prepared = "prepared",
  /** The host's budget leaves no room for a background call */
  NoBudget = "no-budget",
  /** The window is too small to prepare a summary beside the run's calls */
  NoHeadStart = "no-head-start",
  Near = "near",
  Over = "over",
}

export interface Decision {
  kind: DecisionKind;
  reason: DecisionReason;
}

/** Per-session engine state. Plain data: the transitions return new objects. */
export interface EngineState {
  /** Compactions that failed since the last user message */
  turnFailures: number;
  /** Model calls left before compaction may be tried again */
  cooldown: number;
}

export function initialEngineState(): EngineState {
  return { turnFailures: 0, cooldown: 0 };
}

export interface DecideInput {
  /** The next request's input tokens (anchored where possible) */
  tokens: number;
  /**
   * What a compaction now would free, in the units of `tokens`: the items
   * its cut folds, an earlier checkpoint left out (`foldableTokens`)
   */
  foldable: number;
  policy: CompactionPolicy;
  preparation: Preparation;
  /** Whether the host's limits allow a background summary call */
  canPrepare: boolean;
  /**
   * Between messages: nothing waits for the summary, so one is prepared
   * whatever head start the window leaves (`policy.background`)
   */
  idle?: boolean;
  /**
   * The provider refused the request as too long: any fold may help, and
   * the request can't go out without one
   */
  forced?: boolean;
}

function limit(
  state: EngineState,
  input: DecideInput,
): DecisionReason | undefined {
  if (input.foldable < (input.forced ? 1 : input.policy.minFold)) {
    return DecisionReason.NoProgress;
  }
  if (state.turnFailures >= MAX_FAILED_COMPACTIONS_PER_TURN) {
    return DecisionReason.TurnLimit;
  }
  if (state.cooldown > 0) {
    return DecisionReason.Cooldown;
  }
  return undefined;
}

/**
 * What to do before the next request. Below `prepareAt` nothing; from it,
 * prepare a summary in the background. At the threshold, commit a ready
 * preparation; while the request still fits under `waitAt`, send it and let
 * the summary finish (starting one if none runs); from `waitAt` on, await
 * the preparation or compact now.
 *
 * A window too small to prepare beside the run's calls (`policy.background`)
 * starts none before `waitAt`, unless the conversation is `idle`.
 *
 * The limits turn a needed compaction into `Blocked`, so a host can't
 * compact in a loop: nothing worth folding (a fold just made leaves only
 * the newest step, until the next one arrives), three failures in a user
 * turn, and the pause after a failure.
 */
export function decide(state: EngineState, input: DecideInput): Decision {
  const { tokens, policy, preparation, canPrepare } = input;
  const background = policy.background || !!input.idle;
  if (!policy.valid) {
    return { kind: DecisionKind.Blocked, reason: DecisionReason.InvalidPolicy };
  }
  if (tokens < policy.prepareAt) {
    return { kind: DecisionKind.None, reason: DecisionReason.Below };
  }
  const limited = limit(state, input);
  if (tokens >= policy.threshold) {
    if (limited) {
      return { kind: DecisionKind.Blocked, reason: limited };
    }
    if (preparation === Preparation.Ready) {
      return { kind: DecisionKind.CommitPrepared, reason: DecisionReason.Over };
    }
    if (tokens < policy.waitAt && !input.forced) {
      if (preparation === Preparation.Running) {
        return { kind: DecisionKind.None, reason: DecisionReason.Prepared };
      }
      if (!background) {
        return { kind: DecisionKind.None, reason: DecisionReason.NoHeadStart };
      }
      if (canPrepare) {
        return { kind: DecisionKind.Prepare, reason: DecisionReason.Over };
      }
    }
    return preparation === Preparation.None
      ? { kind: DecisionKind.Compact, reason: DecisionReason.Over }
      : { kind: DecisionKind.CommitPrepared, reason: DecisionReason.Over };
  }
  if (limited) {
    return { kind: DecisionKind.None, reason: limited };
  }
  if (preparation !== Preparation.None) {
    return { kind: DecisionKind.None, reason: DecisionReason.Prepared };
  }
  if (!background) {
    return { kind: DecisionKind.None, reason: DecisionReason.NoHeadStart };
  }
  return canPrepare
    ? { kind: DecisionKind.Prepare, reason: DecisionReason.Near }
    : { kind: DecisionKind.None, reason: DecisionReason.NoBudget };
}

/** A new user message: the per-turn limits start over */
export function onUserTurn(state: EngineState): EngineState {
  return { ...state, turnFailures: 0, cooldown: 0 };
}

/** A model call of the conversation (not a summary call) */
export function onCall(state: EngineState): EngineState {
  return { ...state, cooldown: Math.max(0, state.cooldown - 1) };
}

/** A compaction committed: the pause after a failure is over */
export function onCompacted(state: EngineState): EngineState {
  return { ...state, cooldown: 0 };
}

/** A compaction failed or was rejected; it counts toward the turn's limit */
export function onFailed(state: EngineState): EngineState {
  return {
    ...state,
    turnFailures: state.turnFailures + 1,
    cooldown: FAILURE_COOLDOWN_CALLS,
  };
}
