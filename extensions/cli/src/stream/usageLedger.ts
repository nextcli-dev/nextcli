/** Tokens and US dollars that model calls used, or are expected to */
export interface CallUsage {
  tokens: number;
  cost: number;
}

/** Adds what one attempt at a model call used, a discarded one's included */
export type RecordUsage = (usage: CallUsage) => void;

export function addUsage(total: CallUsage, usage: CallUsage): void {
  total.tokens += usage.tokens;
  total.cost += usage.cost;
}

/**
 * What the model calls of one run have used: the main agent's, its
 * subagents' and the summaries of either. Each call adds its own usage, so
 * calls that overlap aren't charged for each other. A call that was let
 * through is held at its estimated size until it settles, so two agents
 * can't both spend the last of a run's limit.
 */
export class UsageLedger {
  private readonly used: CallUsage = { tokens: 0, cost: 0 };
  private readonly held = new Map<
    object,
    { payer: object; estimate: CallUsage }
  >();

  add(usage: CallUsage): void {
    addUsage(this.used, usage);
  }

  /** Holds the next call of `caller`, made for `payer`, at its estimate */
  hold(caller: object, payer: object, estimate: CallUsage): void {
    this.held.set(caller, { payer, estimate });
  }

  isHeld(caller: object): boolean {
    return this.held.has(caller);
  }

  release(caller: object): void {
    this.held.delete(caller);
  }

  /**
   * The usage so far as `payer` must count it: with the calls other agents
   * have open. Its own open calls are left out: its reserve covers them.
   */
  usedBeside(payer: object): CallUsage {
    const total = { ...this.used };
    for (const call of this.held.values()) {
      if (call.payer !== payer) {
        addUsage(total, call.estimate);
      }
    }
    return total;
  }
}
