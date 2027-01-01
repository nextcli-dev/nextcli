import type { SubagentCall } from "./streamChatResponse.types.js";
import {
  addUsage,
  type CallUsage,
  type RecordUsage,
  UsageLedger,
} from "./usageLedger.js";

/**
 * Limits that stop a runaway agent loop (#12702, #12853).
 * Configured once from CLI flags; streamChatResponse and handleToolCalls read them.
 */
export interface AgentLoopLimits {
  /** Maximum model calls in one streamChatResponse run */
  maxTurns: number;
  /** Identical consecutive tool calls (same name and arguments) allowed before the next one is canceled */
  maxIdenticalToolCalls: number;
  /** Stop when this run has used more prompt + completion tokens than this */
  maxSessionTokens?: number;
  /** Stop when this run has cost more than this many US dollars */
  maxCostUsd?: number;
  /** Seconds this process may run, from when the limits were set (--max-time) */
  maxSeconds?: number;
  /** When --max-time runs out, in milliseconds since the epoch */
  deadline?: number;
}

export const DEFAULT_AGENT_LOOP_LIMITS: AgentLoopLimits = {
  maxTurns: 100,
  maxIdenticalToolCalls: 2,
};

let configuredLimits: AgentLoopLimits = { ...DEFAULT_AGENT_LOOP_LIMITS };

export type AgentLoopLimitKind = "turns" | "tokens" | "cost" | "time";

/**
 * How a model call was priced: exact for the price the host bills (a maker's
 * list price on its own API, OneProvider's table), catalog from the
 * provider's own price in the models.dev snapshot, estimated for a price the
 * host may not charge (a gateway, a bridge, OpenRouter's general price), or
 * the flat fallback rate.
 */
export type PriceSource = "exact" | "catalog" | "estimated" | "fallback";

const PRICE_SOURCE_RANK: Record<PriceSource, number> = {
  exact: 0,
  catalog: 1,
  estimated: 2,
  fallback: 3,
};

// What happened in this process, for the headless exit code and usage line
let limitReached: AgentLoopLimitKind | undefined;
let priceSource: PriceSource | undefined;
let catalogDate: string | undefined;

/** The limit that ended a run in this process, if any */
export function getLimitReached(): AgentLoopLimitKind | undefined {
  return limitReached;
}

/** The least exact price source of any model call in this process */
export function getPriceSource(): PriceSource | undefined {
  return priceSource;
}

/** The models.dev snapshot's date, when a price in this process came from it */
export function getCatalogDate(): string | undefined {
  return catalogDate;
}

export function recordPriceSource(
  source: PriceSource,
  fromCatalogOf?: string,
): void {
  catalogDate ??= fromCatalogOf;
  if (
    priceSource === undefined ||
    PRICE_SOURCE_RANK[source] > PRICE_SOURCE_RANK[priceSource]
  ) {
    priceSource = source;
  }
}

function parsePositiveNumber(
  value: string | number | undefined,
  flag: string,
): number | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive number (got ${value})`);
  }
  return parsed;
}

export function configureAgentLoopLimits(options: {
  maxTurns?: string | number;
  maxSessionTokens?: string | number;
  maxCost?: string | number;
  maxTime?: string | number;
}): void {
  const maxSeconds = parsePositiveNumber(options.maxTime, "--max-time");
  configuredLimits = {
    ...DEFAULT_AGENT_LOOP_LIMITS,
    maxTurns:
      parsePositiveNumber(options.maxTurns, "--max-turns") ??
      DEFAULT_AGENT_LOOP_LIMITS.maxTurns,
    maxSessionTokens: parsePositiveNumber(
      options.maxSessionTokens,
      "--max-session-tokens",
    ),
    maxCostUsd: parsePositiveNumber(options.maxCost, "--max-cost"),
    maxSeconds,
    deadline: maxSeconds ? Date.now() + maxSeconds * 1000 : undefined,
  };
}

export function getAgentLoopLimits(): AgentLoopLimits {
  return configuredLimits;
}

export function resetAgentLoopLimits(): void {
  configuredLimits = { ...DEFAULT_AGENT_LOOP_LIMITS };
  limitReached = undefined;
  priceSource = undefined;
  catalogDate = undefined;
}

/** Stable JSON so `{a:1,b:2}` and `{b:2,a:1}` fingerprint the same */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`,
      );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function toolCallFingerprint(name: string, args: unknown): string {
  return `${name}:${stableStringify(args ?? {})}`;
}

export interface LimitWrapUp {
  limit: AgentLoopLimitKind;
  /** The limit in words, for the message that asks for a final answer */
  description: string;
  /**
   * The run is already past the limit, so there must not be another model
   * call. Absent when this call can still be the final answer.
   */
  stop?: boolean;
}

export { AgentLoopLimitError } from "./agentLoopLimitError.js";

/**
 * Budget kept for the final answer: at least 10% of the limit, twice the last
 * call, and one more call like the last one followed by the final call itself.
 * The last term matters when a call is expensive: the call after this one
 * grows the prompt, and the final call has to be paid for out of what is left
 * after it, or the final answer gets no room to be written.
 */
function reserveFor(
  limit: number,
  lastCallUsage: number,
  finalCallUsage = 0,
): number {
  return Math.max(
    limit * 0.1,
    lastCallUsage * 2,
    lastCallUsage + finalCallUsage,
  );
}

/**
 * Decides whether the next model call must be the last one (#12702, #12853):
 * it is the last allowed call, or the tokens or dollars left would not cover
 * the call after it. `used` is the run's own usage, so a resumed session's
 * earlier usage doesn't count.
 *
 * Returns undefined while the run can continue normally. `stop` is set when
 * the run is already past the limit, so the caller must not make another call.
 */
export function checkAgentLoopLimits(
  limits: AgentLoopLimits,
  turn: number,
  used: CallUsage,
  lastCall: CallUsage | undefined,
  estimateFinalCallCost?: () => number,
): LimitWrapUp | undefined {
  const turns: LimitWrapUp = {
    limit: "turns",
    description: `limit of ${limits.maxTurns} model calls (--max-turns)`,
  };
  if (turn > limits.maxTurns) {
    return { ...turns, stop: true };
  }

  const tokensLeft = limits.maxSessionTokens
    ? limits.maxSessionTokens - used.tokens
    : undefined;
  const costLeft = limits.maxCostUsd
    ? limits.maxCostUsd - used.cost
    : undefined;

  // Already over: another call would only spend more.
  if (tokensLeft !== undefined && tokensLeft <= 0) {
    return {
      limit: "tokens",
      description: `limit of ${limits.maxSessionTokens!.toLocaleString()} tokens (--max-session-tokens)`,
      stop: true,
    };
  }
  if (costLeft !== undefined && costLeft <= 0) {
    return {
      limit: "cost",
      description: `cost limit of $${limits.maxCostUsd} (--max-cost)`,
      stop: true,
    };
  }

  if (turn >= limits.maxTurns) {
    return turns;
  }
  if (
    limits.maxSessionTokens &&
    tokensLeft !== undefined &&
    tokensLeft < reserveFor(limits.maxSessionTokens, lastCall?.tokens ?? 0)
  ) {
    return {
      limit: "tokens",
      description: `limit of ${limits.maxSessionTokens.toLocaleString()} tokens (--max-session-tokens)`,
    };
  }
  if (
    limits.maxCostUsd &&
    costLeft !== undefined &&
    costLeft <
      reserveFor(
        limits.maxCostUsd,
        lastCall?.cost ?? 0,
        estimateFinalCallCost?.(),
      )
  ) {
    return {
      limit: "cost",
      description: `cost limit of $${limits.maxCostUsd} (--max-cost)`,
    };
  }
  return undefined;
}

/** The part of --max-time kept for the final answer */
const FINAL_ANSWER_TIME_SHARE = 0.1;

/**
 * Decides whether the next model call must be the last one under --max-time:
 * the time left wouldn't cover another turn as long as the last one (its
 * model call, tools and any compaction) and then the final answer, for which
 * a tenth of the limit is kept. Unlike tokens and dollars, time can't be
 * stopped short: past the deadline the final call is still made. The caller's
 * own timeout should leave it a margin.
 */
function checkTimeLimit(
  limits: AgentLoopLimits,
  lastTurnSeconds: number,
  now = Date.now(),
): LimitWrapUp | undefined {
  if (!limits.maxSeconds || limits.deadline === undefined) {
    return undefined;
  }
  const secondsLeft = (limits.deadline - now) / 1000;
  if (
    secondsLeft >=
    lastTurnSeconds + limits.maxSeconds * FINAL_ANSWER_TIME_SHARE
  ) {
    return undefined;
  }
  return {
    limit: "time",
    description: `time limit of ${limits.maxSeconds} seconds (--max-time)`,
  };
}

function markLimitReached(limit: AgentLoopLimitKind): void {
  limitReached = limit;
}

/** A subagent's run, as the limits see it */
export interface SubagentRun {
  /** The run that started it: the subagent's calls count against its limits */
  parentBudget?: AgentLoopBudget;
  /** Set when the subagent's run ended at one of the limits */
  limitReached?: AgentLoopLimitKind;
  /**
   * Its definition's cap on its own model calls, inside the run's limits:
   * its last call is its final answer, as at --max-turns
   */
  maxTurns?: number;
  /**
   * The Subagent call it runs for: its calls, and the summaries that compact
   * its history, are tagged and summed on it
   */
  call?: SubagentCall;
}

/** Tracks one streamChatResponse run against the configured limits */
export class AgentLoopBudget {
  /**
   * @param estimateFinalCallCost what a final answer would cost now, in US
   * dollars. Only called when --max-cost is set.
   * @param timed whether --max-time applies. A compaction's one call is not
   * timed: a final-answer request there would become the summary.
   * @param subagent a subagent's run. Its calls count against the limits of
   * the run that started it, whose next call and final answer are kept for
   * it: a subagent stops one call early and reserves the run's final answer
   * as well as its own, and those of the subagents that run beside it. The
   * limit it reaches is recorded on it, not for the process.
   * @param options.compacts the run whose history a compaction summarizes.
   * The summary is checked as a run of its own, and that run pays for it.
   * @param options.firstCall the size of the run's first call, before any
   * usage is known. Only called under --max-session-tokens or --max-cost.
   * @param options.continues an ended run that this one goes on with, when a
   * background subagent's report wakes the main agent: its calls and usage
   * count, so a chain of wake-ups can't pass the limits of one message.
   */
  constructor(
    private readonly estimateFinalCallCost?: () => number,
    private readonly timed = true,
    private readonly subagent?: SubagentRun,
    private readonly options: {
      compacts?: AgentLoopBudget;
      firstCall?: () => CallUsage;
      continues?: AgentLoopBudget;
    } = {},
  ) {
    this.parent = subagent?.parentBudget;
    const shared = this.parent ?? options.continues;
    this.ledger = shared?.ledger ?? new UsageLedger();
    this.payer = options.compacts ?? this;
    this.calls = shared?.calls ?? { count: 0 };
    this.unanswered = options.continues?.unanswered ?? new Set();
    this.parent?.unanswered.add(this);
  }

  /** The Subagent call this run is for, when it is a subagent's */
  get subagentCall(): SubagentCall | undefined {
    return this.subagent?.call;
  }

  private readonly limits = getAgentLoopLimits();
  private readonly parent: AgentLoopBudget | undefined;
  /** What the run used; a subagent's is its parent's, a wake-up's its run's */
  private readonly ledger: UsageLedger;
  /** Whose limits its calls are paid from: a compaction's run, or itself */
  private readonly payer: AgentLoopBudget;
  /**
   * The run's model calls so far; a subagent's count with its parent's, a
   * wake-up's with its run's
   */
  private readonly calls: { count: number };
  /** The run's subagents that still have to make their final call */
  private readonly unanswered: Set<AgentLoopBudget>;
  /** A subagent's own model calls, for its maxTurns */
  private ownCalls = 0;
  private lastCall: CallUsage | undefined;
  private lastTurnStartedAt: number | undefined;

  /** A subagent's checks count its parent's next call as already made */
  private turnChecked(turn: number): number {
    return this.parent ? turn + 1 : turn;
  }

  /** What --max-cost keeps for final answers: a subagent's and its parent's */
  private finalCallsCost(): number {
    return (
      (this.estimateFinalCallCost?.() ?? 0) +
      (this.parent?.finalCallsCost() ?? 0)
    );
  }

  /**
   * The subagents beside this run that still have to give their answer: a
   * subagent's siblings, or the ones the run left in the background
   */
  private unansweredBeside(): AgentLoopBudget[] {
    return [...(this.parent ?? this).unanswered].filter(
      (subagent) => subagent !== this,
    );
  }

  private check(turn: number, lastCall = this.lastCall) {
    const used = this.ledger.usedBeside(this);
    // The reserve is sized by the last call. A first call has none, so
    // beside open calls it counts as they do, or both could take the same room
    if (!this.lastCall && this.ledger.heldBeside(this).length > 0) {
      addUsage(used, this.estimateNextCall());
    }
    const checkAt = (atTurn: number) =>
      checkAgentLoopLimits(this.limits, atTurn, used, lastCall, () =>
        this.finalCallsCost(),
      );
    const wrapUp = checkAt(this.turnChecked(turn));
    const others = this.unansweredBeside();
    if (wrapUp || others.length === 0) {
      return wrapUp;
    }
    // Each of the others needs one more call for its answer. When the limit
    // doesn't cover those, this run is at its limit now. It isn't stopped for
    // them.
    for (const other of others) {
      addUsage(used, {
        tokens: other.estimateNextCall().tokens,
        cost: other.estimateFinalCallCost?.() ?? 0,
      });
    }
    const early = checkAt(this.turnChecked(turn) + others.length);
    return early && { limit: early.limit, description: early.description };
  }

  /** The next call's likely size: the last one's, or a first call's estimate */
  private estimateNextCall(): CallUsage {
    const limited = this.limits.maxSessionTokens || this.limits.maxCostUsd;
    const firstCall = limited ? this.options.firstCall : undefined;
    return this.lastCall ?? firstCall?.() ?? { tokens: 0, cost: 0 };
  }

  /** Holds room for the next call, seen by whatever else the run has open */
  private hold(): void {
    this.payer.ledger.hold(this, () => this.estimateNextCall());
  }

  /** Gives back the room of a call that settled, or was never made */
  release(): void {
    this.payer.ledger.release(this);
  }

  /** The run is over and makes no more calls */
  end(): void {
    this.release();
    this.parent?.unanswered.delete(this);
  }

  /**
   * A subagent's own cap: its last allowed call is its final answer, and a
   * call past it is stopped
   */
  private checkOwnTurns(turn: number): LimitWrapUp | undefined {
    const maxTurns = this.subagent?.maxTurns;
    if (maxTurns === undefined || turn < maxTurns) {
      return undefined;
    }
    return {
      limit: "turns",
      description: `limit of ${maxTurns} model calls (maxTurns)`,
      ...(turn > maxTurns && { stop: true }),
    };
  }

  /** The limit that makes a call at `now` the run's last one */
  private wrapUpAt(now: number): LimitWrapUp | undefined {
    const lastTurnSeconds =
      this.lastTurnStartedAt === undefined
        ? 0
        : (now - this.lastTurnStartedAt) / 1000;
    return (
      this.check(this.calls.count + 1) ??
      this.checkOwnTurns(this.ownCalls + 1) ??
      (this.timed
        ? checkTimeLimit(this.limits, lastTurnSeconds, now)
        : undefined)
    );
  }

  /**
   * Whether the run's next call would be its last, or would take the room its
   * background subagents need for their answers
   */
  atLimit(): boolean {
    return this.wrapUpAt(Date.now()) !== undefined;
  }

  /**
   * Whether the run is past a limit, so it makes no more calls. The room
   * that open calls hold doesn't count: they can use less.
   */
  isUsedUp(): boolean {
    const turn = this.calls.count + 1;
    const used = this.ledger.settled();
    return !!checkAgentLoopLimits(this.limits, turn, used, undefined)?.stop;
  }

  /**
   * How long the run may wait for its background subagents under --max-time,
   * in milliseconds since the epoch: until only the time kept for its final
   * answer is left
   */
  waitUntil(): number | undefined {
    const { deadline, maxSeconds } = this.limits;
    return deadline !== undefined && maxSeconds
      ? deadline - maxSeconds * FINAL_ANSWER_TIME_SHARE * 1000
      : undefined;
  }

  /**
   * Call before each model call. Returns the limit when this call must be
   * the last one, and records it for the headless exit code, or a
   * subagent's on its run: the main session's own limit decides the code.
   * The call is held from here until `measure` settles it, or `release`.
   */
  nextTurn(): LimitWrapUp | undefined {
    const turn = this.calls.count + 1;
    const now = Date.now();
    const wrapUp = this.wrapUpAt(now);
    this.lastTurnStartedAt = now;
    // A call that is stopped isn't made: a subagent stopped at the limit
    // leaves the run's next call to its parent
    if (!wrapUp?.stop) {
      this.calls.count = turn;
      this.ownCalls++;
      this.hold();
    }
    if (wrapUp) {
      this.parent?.unanswered.delete(this);
    }
    if (wrapUp && this.subagent) {
      this.subagent.limitReached = wrapUp.limit;
    } else if (wrapUp) {
      markLimitReached(wrapUp.limit);
    }
    return wrapUp;
  }

  /**
   * Whether the run can make one call it didn't plan, using about `call`
   * (a compaction's retry, between this turn's check and its model call).
   * It is checked as the next turn, ahead of the turn's own call: it must
   * not be the run's last allowed call, so the turn's own call isn't the
   * last either, and the tokens and dollars left must keep the reserve any
   * turn keeps for this call (twice its size, and with --max-cost the final
   * answer after it). When it can, it counts as one of the run's calls.
   */
  allowsExtraCall(call: CallUsage): boolean {
    if (this.check(this.calls.count + 1, call)) {
      return false;
    }
    this.calls.count++;
    return true;
  }

  /**
   * Whether the run can make a call beside its own, using about `call` (a
   * checkpoint summary prepared in the background): the tokens and dollars
   * left must keep the reserve the run's next call keeps with this call
   * added, and that next call must not be the run's last. It counts no
   * turn: a summary call is a run of its own, as a compaction's is.
   */
  allowsBackgroundCall(call: CallUsage): boolean {
    const reserve = {
      tokens: (this.lastCall?.tokens ?? 0) + call.tokens,
      cost: (this.lastCall?.cost ?? 0) + call.cost,
    };
    return !this.check(this.calls.count + 1, reserve);
  }

  /**
   * Dollars left under --max-cost, or undefined without a cost limit. For a
   * subagent, the final answers of its parent and its siblings are taken off.
   */
  costLeft(): number | undefined {
    if (!this.limits.maxCostUsd) {
      return undefined;
    }
    // A run's own subagents have all ended by its last call
    const siblings = this.parent ? this.unansweredBeside() : [];
    return siblings.reduce(
      (left, sibling) => left - (sibling.estimateFinalCallCost?.() ?? 0),
      this.limits.maxCostUsd -
        this.ledger.usedBeside(this).cost -
        (this.parent?.finalCallsCost() ?? 0),
    );
  }

  /**
   * Runs one model call, which records what each of its attempts used, and
   * remembers its size: the reserve kept for the next call is twice this one.
   * Calls beside it (a background summary, another agent's) record their own.
   */
  async measure<T>(call: (record: RecordUsage) => Promise<T>): Promise<T> {
    this.hold();
    const used: CallUsage = { tokens: 0, cost: 0 };
    try {
      const result = await call((usage) => {
        addUsage(used, usage);
        this.ledger.add(usage);
        if (this.payer !== this) {
          this.payer.ledger.add(usage);
        }
      });
      this.lastCall = used;
      return result;
    } finally {
      this.release();
    }
  }
}

// The wrap-up message around the limit's description: what
// isWrapUpMessage recognises
const WRAP_UP_LEAD = "This run has reached its ";
const WRAP_UP_END = [
  ". Stop working now and do not call any tools.",
  "Give your final answer from what you have found so far, in the format the task asked for.",
  "Say briefly what you did not get to check.",
].join(" ");
/**
 * A limit's description: it ends with the flag that set the limit, or a
 * subagent definition's maxTurns
 */
const WRAP_UP_LIMIT =
  /^[^\n]+ \((?:--max-(?:turns|session-tokens|cost|time)|maxTurns)\)$/;

/** Sent before the last model call of a run that reached a limit */
export function wrapUpMessage(wrapUp: LimitWrapUp): string {
  return `${WRAP_UP_LEAD}${wrapUp.description}${WRAP_UP_END}`;
}

/** Whether a user message is one `wrapUpMessage` wrote, word for word */
export function isWrapUpMessage(text: string): boolean {
  if (!text.startsWith(WRAP_UP_LEAD) || !text.endsWith(WRAP_UP_END)) {
    return false;
  }
  const limit = text.slice(WRAP_UP_LEAD.length, -WRAP_UP_END.length);
  return WRAP_UP_LIMIT.test(limit);
}
