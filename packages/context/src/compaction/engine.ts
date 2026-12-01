import type { CompactionPolicy } from "./policy.js";

/** At most this many compactions (done or failed) per user turn */
export const MAX_COMPACTIONS_PER_TURN = 3;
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
  /** At the threshold with a preparation: commit it, awaiting it if it still runs */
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
  NoProgress = "no-progress",
  /** A preparation already exists */
  Prepared = "prepared",
  /** The host's budget leaves no room for a background call */
  NoBudget = "no-budget",
  Near = "near",
  Over = "over",
}

export interface Decision {
  kind: DecisionKind;
  reason: DecisionReason;
}

/** Per-session engine state. Plain data: the transitions return new objects. */
export interface EngineState {
  /** Compactions done or failed since the last user message */
  turnCompactions: number;
  /** Model calls left before compaction may be tried again */
  cooldown: number;
  /** The last compaction left the input at or above `prepareAt` */
  stalled: boolean;
}

export function initialEngineState(): EngineState {
  return { turnCompactions: 0, cooldown: 0, stalled: false };
}

export interface DecideInput {
  /** The next request's input tokens (anchored where possible) */
  tokens: number;
  policy: CompactionPolicy;
  preparation: Preparation;
  /** Whether the host's limits allow a background summary call */
  canPrepare: boolean;
}

function limit(state: EngineState): DecisionReason | undefined {
  if (state.stalled) {
    return DecisionReason.NoProgress;
  }
  if (state.turnCompactions >= MAX_COMPACTIONS_PER_TURN) {
    return DecisionReason.TurnLimit;
  }
  if (state.cooldown > 0) {
    return DecisionReason.Cooldown;
  }
  return undefined;
}

/**
 * What to do before the next request. Below `prepareAt` nothing; from it,
 * prepare a summary in the background; at the threshold, commit the
 * preparation or compact. The limits (per turn, after a failure, after a
 * compaction that didn't get below `prepareAt`) turn a needed compaction
 * into `Blocked`, so a host can't compact in a loop.
 */
export function decide(state: EngineState, input: DecideInput): Decision {
  const { tokens, policy, preparation, canPrepare } = input;
  if (!policy.valid) {
    return { kind: DecisionKind.Blocked, reason: DecisionReason.InvalidPolicy };
  }
  if (tokens < policy.prepareAt) {
    return { kind: DecisionKind.None, reason: DecisionReason.Below };
  }
  const limited = limit(state);
  if (tokens >= policy.threshold) {
    if (limited) {
      return { kind: DecisionKind.Blocked, reason: limited };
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
  return canPrepare
    ? { kind: DecisionKind.Prepare, reason: DecisionReason.Near }
    : { kind: DecisionKind.None, reason: DecisionReason.NoBudget };
}

/** A new user message: the per-turn limits start over */
export function onUserTurn(state: EngineState): EngineState {
  return { ...state, turnCompactions: 0, cooldown: 0, stalled: false };
}

/** A model call of the conversation (not a summary call) */
export function onCall(state: EngineState): EngineState {
  return { ...state, cooldown: Math.max(0, state.cooldown - 1) };
}

/** A compaction committed; `after` is the input it left */
export function onCompacted(
  state: EngineState,
  after: number,
  policy: CompactionPolicy,
): EngineState {
  return {
    turnCompactions: state.turnCompactions + 1,
    cooldown: 0,
    stalled: after >= policy.prepareAt,
  };
}

/** A compaction failed or was rejected; it counts toward the turn's limit */
export function onFailed(state: EngineState): EngineState {
  return {
    ...state,
    turnCompactions: state.turnCompactions + 1,
    cooldown: FAILURE_COOLDOWN_CALLS,
  };
}
