import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { clearLastResponseUsage } from "../context/lastUsage.js";
import type { ChatHistoryState } from "../services/ChatHistoryService.js";
import { services } from "../services/index.js";
import {
  backgroundSubagents,
  dropSubagents,
  runningSubagents,
} from "../subagent/background.js";
import type { UndoPlan } from "../undo/SnapshotService.js";
import {
  applyRedo,
  applyUndo,
  findUndoTarget,
  planUndo,
} from "../undo/turnSnapshot.js";

export interface UndoState {
  /** Oldest first. The last choice is the target of /undo. */
  choices: { id: string; fromIndex: number }[];
  message?: string;
  redoId?: string;
  redoMessage?: string;
}

export interface UndoPreview {
  id: string;
  fromIndex: number;
  turns: number;
  plan: Omit<UndoPlan["plan"], "targets">;
}

// getState is stable across polls but changes even when the history is
// replaced with another of the same length. Keep at most one open preview.
let cached:
  | {
      history: ChatHistoryState;
      state: UndoState;
      indices: Map<string, number>;
    }
  | undefined;
let preview: { id: string; state: UndoState; plan: UndoPlan } | undefined;

const stale = "This restore choice is stale. Open the selector again.";
const wait = "Wait for background subagents to finish, or stop them in /jobs.";

/** No git work on the polling path. Only a selector asks for a file list. */
export function getUndoState(): UndoState {
  const { chatHistory, snapshot } = services;
  if (runningSubagents().length || !snapshot.isEnabled()) {
    cached = undefined;
    preview = undefined;
    return {
      choices: [],
      message: snapshot.isEnabled() ? wait : snapshot.offMessage("Undo"),
      redoMessage: snapshot.isEnabled() ? wait : snapshot.offMessage("Redo"),
    };
  }
  const history = chatHistory.getState();
  if (
    snapshot.getState().canRedo &&
    !snapshot.matchesRedoHistory(history.history)
  ) {
    snapshot.clearRedo();
  }
  const { canRedo } = snapshot.getState();
  if (cached?.history === history && !!cached.state.redoId === canRedo) {
    return cached.state;
  }

  const items = history.history;
  const target = findUndoTarget(items);
  // /state omits system messages, including permission notices. Never expose
  // an internal history index as an index into the displayed conversation.
  const indices = new Map<string, number>();
  const choices: UndoState["choices"] = [];
  let visible = 0;
  items.forEach((item, index) => {
    if (item.message.role === "system") return;
    if (snapshot.canRestore(items, index)) {
      const id = randomUUID();
      indices.set(id, index);
      choices.push({ id, fromIndex: visible });
    }
    visible++;
  });
  const state: UndoState = {
    choices,
    ...("message" in target && { message: target.message }),
    ...(canRedo
      ? { redoId: randomUUID() }
      : { redoMessage: "Nothing to redo." }),
  };
  cached = { history, state, indices };
  preview = undefined;
  return state;
}

function choiceId(body: unknown, withMode = false): string {
  if (
    !body ||
    typeof body !== "object" ||
    !("id" in body) ||
    typeof body.id !== "string" ||
    !body.id ||
    Object.keys(body).some(
      (key) => key !== "id" && !(withMode && key === "mode"),
    )
  ) {
    throw new Error("Invalid restore choice.");
  }
  return body.id;
}

/** Wait for any late subagent writes, then return only display data. */
export async function previewUndo(body: unknown): Promise<UndoPreview> {
  const state = getUndoState();
  if (state.message) throw new Error(state.message);
  const id = choiceId(body);
  const choice = state.choices.find((item) => item.id === id);
  const index = cached?.indices.get(id);
  if (!choice || index === undefined) throw new Error(stale);
  const before = services.chatHistory.getHistory();
  const plan = await planUndo(index);
  const after = services.chatHistory.getHistory();
  // Storing the late checkpoint can replace the item, not its message.
  if (
    runningSubagents().length ||
    before.length !== after.length ||
    before.some((item, i) => item.message !== after[i].message)
  ) {
    throw new Error(stale);
  }
  preview = { id: randomUUID(), state: getUndoState(), plan };
  const { restore, delete: remove, conflicts, skipped } = plan.plan;
  return {
    id: preview.id,
    fromIndex: choice.fromIndex,
    turns: plan.turns,
    plan: { restore, delete: remove, conflicts, skipped },
  };
}

async function restore(work: ReturnType<typeof applyUndo>): Promise<string> {
  try {
    const result = await work;
    if (result.history) {
      clearLastResponseUsage();
      services.chatHistory.setHistory(result.history);
    }
    return result.message;
  } finally {
    // Polls during a code-only restore still see the old history. The top
    // redo entry may have changed even if canRedo is still true.
    cached = undefined;
    preview = undefined;
  }
}

export async function undo(body: unknown): Promise<string> {
  const state = getUndoState();
  if (state.message) throw new Error(state.message);
  const id = choiceId(body, true);
  if (
    !body ||
    typeof body !== "object" ||
    !("mode" in body) ||
    (body.mode !== "code" && body.mode !== "code-and-conversation")
  ) {
    throw new Error("Invalid restore mode.");
  }
  if (!preview || preview.state !== state || preview.id !== id) {
    throw new Error(stale);
  }
  const { plan } = preview;
  preview = undefined;
  // Don't overwrite a new conflict the person wasn't shown.
  const current = await planUndo(plan.fromIndex);
  if (getUndoState() !== state || !isDeepStrictEqual(current, plan)) {
    throw new Error(stale);
  }
  const message = await restore(
    applyUndo(services.chatHistory.getHistory(), current, body.mode),
  );
  const unread = backgroundSubagents().length;
  dropSubagents();
  return unread
    ? `${message} ${unread} unread subagent ${unread === 1 ? "report was" : "reports were"} dropped.`
    : message;
}

export async function redo(body: unknown): Promise<string> {
  const state = getUndoState();
  if (state.redoMessage) throw new Error(state.redoMessage);
  if (choiceId(body) !== state.redoId) throw new Error(stale);
  if (
    !services.snapshot.matchesRedoHistory(services.chatHistory.getHistory())
  ) {
    services.snapshot.clearRedo();
    throw new Error("Nothing to redo.");
  }
  return restore(applyRedo(services.chatHistory.getHistory()));
}
