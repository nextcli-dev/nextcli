import { useEffect, useRef, useState } from "react";

import type { AgentLoopBudget } from "../../stream/agentLoopLimits.js";
import { messageQueue, type QueuedMessage } from "../../stream/messageQueue.js";
import { onSubagentsChanged, runToWake } from "../../subagent/background.js";
import { outsideTraceChain } from "../../trace/trace.js";

interface WakeOptions {
  /** There is a model, and no open screen changes the conversation */
  canWake: boolean;
  /** Runs the main agent on the reports that came */
  wake: (continues: AgentLoopBudget | undefined) => Promise<void>;
  /** Sends a message the user queued, or runs the command it holds */
  sendQueued: (queued: QueuedMessage) => Promise<void>;
}

/**
 * Starts what comes next when the main agent is idle: the messages the user
 * queued during a turn, one by one, then a turn for the background subagents'
 * reports that came. Reports that came together start one turn. One that
 * comes during a turn may also be read at its next model call.
 */
export function useWake({ canWake, wake, sendQueued }: WakeOptions) {
  const latest = useRef({ canWake, wake, sendQueued });
  latest.current = { canWake, wake, sendQueued };
  /** The turns that run now: one, and for a moment the one Escape stopped */
  const turns = useRef(0);
  const [turnsEnded, setTurnsEnded] = useState(0);
  /** The running turn is a wake-up's or a queued message's */
  const startedItself = useRef(false);
  /** The user stopped the main agent, so only their next message starts it */
  const stopped = useRef(false);

  const inTurn = async <T>(turn: () => Promise<T>): Promise<T> => {
    turns.current++;
    try {
      return await turn();
    } finally {
      turns.current--;
      // The next one starts after a render, with what this one changed: the
      // conversation, the model, or the screen it opened
      setTurnsEnded((count) => count + 1);
    }
  };

  const isIdle = () => turns.current === 0 && latest.current.canWake;

  const start = (turn: () => Promise<void>) => {
    startedItself.current = true;
    // A report comes in the async context of the run that started its
    // subagent, which this turn isn't part of
    void outsideTraceChain(() =>
      inTurn(() =>
        // Before the turn is over: the next one may start itself then
        turn().finally(() => {
          startedItself.current = false;
        }),
      ),
    );
  };

  const wakeIfIdle = () => {
    const run =
      isIdle() && !stopped.current && messageQueue.getQueueLength() === 0
        ? runToWake()
        : undefined;
    if (run) {
      start(() => latest.current.wake(run.budget));
    }
  };

  const startNext = () => {
    const queued = isIdle() ? messageQueue.getNextMessage() : undefined;
    if (queued) {
      start(() => latest.current.sendQueued(queued));
    } else {
      wakeIfIdle();
    }
  };

  useEffect(() => onSubagentsChanged(wakeIfIdle), []);
  // Messages and reports may have waited for a turn, or for a screen to close
  useEffect(startNext, [turnsEnded, canWake]);

  return {
    /**
     * Runs a user's message, a command or a change to the conversation as the
     * main agent's turn: nothing else starts until it is done
     */
    inTurn,
    /**
     * Whether a message sent now goes after others: the running turn started
     * itself, which the screen may not show yet, or queued messages are next
     */
    isBehindOthers: () =>
      startedItself.current ||
      (latest.current.canWake && messageQueue.getQueueLength() > 0),
    /** Keeps reports for the user's next message, until `allow` */
    hold: () => {
      stopped.current = true;
    },
    allow: () => {
      stopped.current = false;
    },
  };
}
