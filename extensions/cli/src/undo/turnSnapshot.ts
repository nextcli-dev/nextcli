import type { ChatHistoryItem } from "@nextcli/chat-contracts";

import { services } from "../services/index.js";
import { getCurrentSession } from "../session.js";
import { isPersonsMessage } from "../stream/hostMessages.js";
import { runningSubagents, subagentsEnded } from "../subagent/background.js";
import { logger } from "../util/logger.js";

import { setBeforeFileWriteHook } from "./beforeFileWrite.js";
import type { OpenTurn, UndoPlan } from "./SnapshotService.js";

/**
 * The message a turn answers: the newest one a person wrote, so a turn that
 * a subagent's report starts is part of that message's turn. After a
 * compaction only cn's own messages may be left.
 */
function lastUserIndex(history: readonly ChatHistoryItem[]): number {
  const index = history.findLastIndex(isPersonsMessage);
  return index >= 0
    ? index
    : history.findLastIndex((item) => item.message.role === "user");
}

/** A turn that ended while background subagents, which may write files, ran */
let unfinished: OpenTurn | undefined;
/** Stores that turn's end again, once the last of them has ended */
let storingLateEnd: Promise<void> = Promise.resolve();

export async function beginTurnSnapshot(): Promise<OpenTurn | undefined> {
  if (unfinished) {
    // What they write from now on is part of the new turn
    const previous = unfinished;
    unfinished = undefined;
    await storeTurnEnd(previous);
  }
  const snapshot = services.snapshot;
  // A server's initial prompt may arrive while git is still opening.
  // beginTurn waits for it and returns undefined when snapshots are off.
  const history = services.chatHistory.getHistory();
  const index = lastUserIndex(history);
  if (index < 0) return undefined;
  const begun = await snapshot.beginTurn(
    getCurrentSession().sessionId,
    history[index].checkpoint,
  );
  if (!begun) {
    setBeforeFileWriteHook(undefined);
    return undefined;
  }
  if (!history[index].checkpoint) {
    services.chatHistory.setCheckpoint(index, begun.checkpoint);
  }
  const turn = begun.turn;
  setBeforeFileWriteHook((paths) => preserveBeforeWrite(turn, paths));
  return turn;
}

function messageWithStart(start: string): number {
  const history = services.chatHistory.getHistory();
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];
    if (item.message.role !== "user") continue;
    if (item.checkpoint?.roots.some((root) => root.start === start)) return i;
  }
  return -1;
}

/** Stored at once, so undo of an interrupted turn covers them too. */
async function preserveBeforeWrite(
  turn: OpenTurn,
  paths: string[],
): Promise<void> {
  const preserved = await services.snapshot.preserve(turn, paths);
  if (!preserved) return;
  const index = messageWithStart(preserved.replaces);
  if (index >= 0) {
    services.chatHistory.setCheckpoint(index, preserved.checkpoint);
  }
}

/**
 * Ends the turn. While background subagents run, their writes still belong to
 * it: its end is stored now, and again once the last of them has ended.
 */
export async function finishTurnSnapshot(turn: OpenTurn): Promise<void> {
  if (runningSubagents().length === 0) {
    setBeforeFileWriteHook(undefined);
    await storeTurnEnd(turn);
    return;
  }
  unfinished = turn;
  const stored = storeTurnEnd(turn);
  storingLateEnd = Promise.all([stored, subagentsEnded()]).then(async () => {
    // A turn that began meanwhile stored this one's end
    if (unfinished === turn) {
      unfinished = undefined;
      await finishTurnSnapshot(turn);
    }
  });
  await stored;
}

/**
 * What undoing the turns from a message on would do, once the files that
 * background subagents wrote last are part of their turn
 */
export async function planUndo(fromIndex: number): Promise<UndoPlan> {
  await storingLateEnd;
  return services.snapshot.planUndo(
    services.chatHistory.getHistory(),
    fromIndex,
  );
}

async function storeTurnEnd(turn: OpenTurn): Promise<void> {
  const checkpoint = await services.snapshot.finishTurn(turn);
  if (!checkpoint) return;
  // By start snapshot: compaction may have moved the message
  const index = messageWithStart(turn.start);
  if (index >= 0) {
    services.chatHistory.setCheckpoint(index, checkpoint);
    return;
  }
  logger.debug("The turn's message is gone; its end snapshot isn't stored");
}

export type RestoreMode = "code-and-conversation" | "code";

export function findUndoTarget(
  history: readonly ChatHistoryItem[],
): { fromIndex: number } | { message: string } {
  const snapshot = services.snapshot;
  if (!snapshot.isEnabled()) {
    return { message: snapshot.offMessage("Undo") };
  }
  const fromIndex = snapshot.lastUndoableIndex(history);
  if (fromIndex === undefined) {
    return { message: "Nothing to undo: no turn in this chat has a snapshot." };
  }
  return { fromIndex };
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export async function applyUndo(
  history: readonly ChatHistoryItem[],
  plan: UndoPlan,
  mode: RestoreMode,
): Promise<{ history?: ChatHistoryItem[]; message: string }> {
  const removed =
    mode === "code-and-conversation"
      ? history.slice(plan.fromIndex)
      : undefined;
  const result = await services.snapshot.undo(plan, removed, history);
  const parts = [
    `Restored ${plural(result.restored.length, "file")}`,
    `deleted ${plural(result.deleted.length, "file")}`,
  ];
  let message = `${parts.join(", ")}. Use /redo to put them back.`;
  if (result.keptIgnored.length > 0) {
    message += ` Kept ${result.keptIgnored.join(", ")}: ignored by git.`;
  }
  const skipped = [...new Set([...plan.plan.skipped, ...result.skipped])];
  if (skipped.length > 0) {
    message += ` Left as they are (submodules, git metadata): ${skipped.join(", ")}.`;
  }
  if (mode === "code-and-conversation") {
    message += " Press ↑ to recall the prompt.";
  }
  const running = services.backgroundJobs.getRunningJobCount();
  if (running > 0) {
    message += ` ${plural(running, "background job")} still running may change files again.`;
  }
  return {
    history: removed ? history.slice(0, plan.fromIndex) : undefined,
    message,
  };
}

export async function applyRedo(
  history: readonly ChatHistoryItem[],
): Promise<{ history?: ChatHistoryItem[]; message: string }> {
  if (!services.snapshot.isEnabled()) {
    return { message: services.snapshot.offMessage("Redo") };
  }
  if (!services.snapshot.matchesRedoHistory(history)) {
    services.snapshot.clearRedo();
    return { message: "Nothing to redo." };
  }
  const redone = await services.snapshot.redo();
  if (!redone) return { message: "Nothing to redo." };
  const { result, removedHistory } = redone;
  const changed = result.restored.length + result.deleted.length;
  return {
    history: removedHistory ? [...history, ...removedHistory] : undefined,
    message: `Re-applied the undone turn (${plural(changed, "file")}).`,
  };
}
