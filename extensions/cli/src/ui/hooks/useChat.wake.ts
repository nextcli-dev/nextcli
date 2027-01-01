import { useEffect, useRef } from "react";

import type { AgentLoopBudget } from "../../stream/agentLoopLimits.js";
import { onSubagentsChanged, runToWake } from "../../subagent/background.js";
import { outsideTraceChain } from "../../trace/trace.js";

interface WakeOptions {
  /** No open screen changes the conversation */
  canWake: boolean;
  /** Runs the main agent on the reports that came */
  wake: (continues: AgentLoopBudget | undefined) => Promise<void>;
}

/**
 * Starts a turn for a background subagent's report that comes while the main
 * agent is idle. Reports that came together start one turn. One that comes
 * during a turn is read at its next model call, or starts a turn after it
 * and after the messages the user queued.
 */
export function useWake({ canWake, wake }: WakeOptions) {
  const latest = useRef({ canWake, wake });
  latest.current = { canWake, wake };
  /** The turns that run now: one, and for a moment the one Escape stopped */
  const turns = useRef(0);
  const waking = useRef(false);
  /** The user stopped the main agent, so only their next message starts it */
  const stopped = useRef(false);

  const inTurn = async <T>(turn: () => Promise<T>): Promise<T> => {
    turns.current++;
    try {
      return await turn();
    } finally {
      turns.current--;
      wakeIfIdle();
    }
  };

  const wakeIfIdle = () => {
    const run =
      turns.current === 0 && !stopped.current && latest.current.canWake
        ? runToWake()
        : undefined;
    if (!run) {
      return;
    }
    waking.current = true;
    // A report comes in the async context of the run that started its
    // subagent, which this turn isn't part of
    void outsideTraceChain(() =>
      inTurn(() =>
        // Before the turn is over: another report may start the next one then
        latest.current.wake(run.budget).finally(() => {
          waking.current = false;
        }),
      ),
    );
  };

  useEffect(() => onSubagentsChanged(wakeIfIdle), []);
  // A report may have come while a screen was open
  useEffect(wakeIfIdle, [canWake]);

  return {
    /** Runs a user's message, command or restore as the main agent's turn */
    inTurn,
    /** Whether the running turn is a wake-up */
    isWaking: () => waking.current,
    /** Keeps reports for the user's next message, until `allow` */
    hold: () => {
      stopped.current = true;
    },
    allow: () => {
      stopped.current = false;
    },
  };
}
