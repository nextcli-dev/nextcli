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
  private readonly held = new Map<object, CallUsage>();

  add(usage: CallUsage): void {
    addUsage(this.used, usage);
  }

  /** What the calls that ended have used, without the open ones */
  settled(): Readonly<CallUsage> {
    return this.used;
  }

  /** Holds the next call of `caller` at its estimate, unless it is held */
  hold(caller: object, estimate: () => CallUsage): void {
    if (!this.held.has(caller)) {
      this.held.set(caller, estimate());
    }
  }

  release(caller: object): void {
    this.held.delete(caller);
  }

  /** The open calls beside `caller`'s own, a summary it pays for included */
  heldBeside(caller: object): CallUsage[] {
    return [...this.held]
      .filter(([other]) => other !== caller)
      .map(([, estimate]) => estimate);
  }

  /**
   * The usage so far as `caller` must count it: with the calls open beside
   * its own. Its own open call is left out: its reserve covers it.
   */
  usedBeside(caller: object): CallUsage {
    const total = { ...this.used };
    for (const estimate of this.heldBeside(caller)) {
      addUsage(total, estimate);
    }
    return total;
  }
}
