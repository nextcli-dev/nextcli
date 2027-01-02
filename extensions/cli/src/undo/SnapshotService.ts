import { isDeepStrictEqual } from "node:util";
import * as path from "path";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import {
  openSnapshotter,
  RestoreError,
  type RestoreResult,
  type RestoreTarget,
  type RevertPlan,
  type Snapshotter,
  type TurnCheckpoint,
  type TurnSnapshot,
} from "@nextcli/snapshot";

import { env } from "../env.js";
import { BaseService } from "../services/BaseService.js";
import { logger } from "../util/logger.js";

export interface SnapshotServiceState {
  enabled: boolean;
  reason?: string;
  root?: string;
  canRedo: boolean;
}

export interface SnapshotServiceOptions {
  enabled: boolean;
  cwd?: string;
  storeRoot?: string;
}

export interface UndoPlan {
  fromIndex: number;
  turns: number;
  plan: RevertPlan;
}

interface RedoEntry {
  targets: RestoreTarget[];
  /** Messages the undo removed. */
  removedHistory?: ChatHistoryItem[];
  /** Conversation that must still be present for /redo. */
  keptHistory?: ChatHistoryItem[];
}

export interface OpenTurn {
  start: string;
  pinPrefix: string;
  written: string[];
}

/** The terminal UI and `cn serve` have someone to request a restore. */
export function shouldSnapshot(
  options: {
    headless?: boolean;
    approvalsAvailable?: boolean;
    snapshots?: boolean;
  },
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = environment.NEXTCLI_SNAPSHOTS?.trim().toLowerCase();
  const offByEnv = value === "0" || value === "false" || value === "off";
  const attended = !options.headless || options.approvalsAvailable === true;
  return attended && options.snapshots !== false && !offByEnv;
}

export class SnapshotService extends BaseService<SnapshotServiceState> {
  private snapshotter: Snapshotter | undefined;
  private redoStack: RedoEntry[] = [];
  private opening: Promise<void> = Promise.resolve();
  private background: Promise<unknown> = Promise.resolve();
  /** One at a time: each preserve extends the turn's start. */
  private preserving: Promise<unknown> = Promise.resolve();
  private preserveCount = 0;

  constructor() {
    super("SnapshotService", { enabled: false, canRedo: false });
  }

  async doInitialize(
    options: SnapshotServiceOptions = { enabled: false },
  ): Promise<SnapshotServiceState> {
    this.snapshotter = undefined;
    this.redoStack = [];
    if (!options.enabled) {
      this.opening = Promise.resolve();
      return { enabled: false, reason: "off", canRedo: false };
    }
    // In the background, so startup never waits for git
    this.opening = this.open(options);
    return { enabled: false, reason: "starting", canRedo: false };
  }

  private async open(options: SnapshotServiceOptions): Promise<void> {
    try {
      const result = await openSnapshotter({
        cwd: options.cwd ?? process.cwd(),
        storeRoot:
          options.storeRoot ?? path.join(env.continueHome, "snapshots"),
      });
      if (!result.ok) {
        logger.debug("Snapshots are off", result);
        this.setState({ enabled: false, reason: result.reason });
        return;
      }
      const snapshotter = result.snapshotter;
      this.snapshotter = snapshotter;
      this.setState({
        enabled: true,
        reason: undefined,
        root: snapshotter.toplevel,
      });
      // The first capture hashes the whole tree; don't make a turn wait
      this.background = snapshotter
        .capture()
        .then(() => snapshotter.prune())
        .catch((error) => logger.debug("Snapshot warm-up failed", { error }));
    } catch (error) {
      logger.debug("Snapshots couldn't be set up", { error });
      this.setState({ enabled: false, reason: "error" });
    }
  }

  isEnabled(): boolean {
    return !!this.snapshotter;
  }

  async settled(): Promise<void> {
    await this.opening;
    await this.background;
  }

  /** Undefined if off or failed. Also makes the last undo final. */
  async beginTurn(
    sessionId: string,
    existing?: TurnCheckpoint,
  ): Promise<{ checkpoint: TurnCheckpoint; turn: OpenTurn } | undefined> {
    await this.opening;
    const snapshotter = this.snapshotter;
    if (!snapshotter) return undefined;
    this.clearRedo();
    // A resumed turn keeps its first start
    const root = existing?.roots.find((r) => r.root === snapshotter.toplevel);
    const pinPrefix = `${sessionId}/${Date.now()}`;
    try {
      const start =
        root?.start ?? (await snapshotter.capture(`${pinPrefix}/start`));
      const written = root?.written ?? [];
      return {
        checkpoint: {
          v: 1,
          roots: [
            {
              root: snapshotter.toplevel,
              start,
              ...(written.length > 0 ? { written } : {}),
            },
          ],
        },
        turn: { start, pinPrefix, written: [...written] },
      };
    } catch (error) {
      logger.warn("Could not snapshot the work tree before the turn", {
        error,
      });
      return undefined;
    }
  }

  /**
   * Before a file tool writes; returns the checkpoint if it changed, and the
   * start it replaces. Another write may have changed it while this one waited.
   */
  preserve(
    turn: OpenTurn,
    paths: string[],
  ): Promise<{ replaces: string; checkpoint: TurnCheckpoint } | undefined> {
    const next = this.preserving.then(async () => {
      const snapshotter = this.snapshotter;
      if (!snapshotter) return undefined;
      const count = ++this.preserveCount;
      const result = await snapshotter.preserve(
        turn,
        paths,
        `${turn.pinPrefix}/start-${count}`,
      );
      if (
        result.start === turn.start &&
        result.written.length === turn.written.length
      ) {
        return undefined;
      }
      const replaces = turn.start;
      turn.start = result.start;
      turn.written = result.written;
      return {
        replaces,
        checkpoint: {
          v: 1 as const,
          roots: [
            {
              root: snapshotter.toplevel,
              start: turn.start,
              written: turn.written,
            },
          ],
        },
      };
    });
    this.preserving = next.catch(() => {});
    return next;
  }

  async finishTurn(turn: OpenTurn): Promise<TurnCheckpoint | undefined> {
    const snapshotter = this.snapshotter;
    if (!snapshotter) return undefined;
    try {
      await this.preserving;
      const { end, files } = await snapshotter.finishTurn(
        turn.start,
        `${turn.pinPrefix}/end`,
        turn.written,
      );
      return {
        v: 1,
        roots: [
          {
            root: snapshotter.toplevel,
            start: turn.start,
            end,
            files,
            ...(turn.written.length > 0 ? { written: turn.written } : {}),
          },
        ],
      };
    } catch (error) {
      logger.warn("Could not snapshot the work tree after the turn", {
        error,
      });
      return undefined;
    }
  }

  lastUndoableIndex(history: readonly ChatHistoryItem[]): number | undefined {
    for (let i = history.length - 1; i >= 0; i--) {
      if (this.turnSnapshot(history[i])) return i;
    }
    return undefined;
  }

  canRestore(history: readonly ChatHistoryItem[], index: number): boolean {
    return !!this.turnSnapshot(history[index]);
  }

  async planUndo(
    history: readonly ChatHistoryItem[],
    fromIndex: number,
  ): Promise<UndoPlan> {
    const snapshotter = this.requireSnapshotter();
    const turns = this.turnsFrom(history, fromIndex);
    if (turns.length === 0) {
      throw new Error("This message has no snapshot to restore.");
    }
    return {
      fromIndex,
      turns: turns.length,
      plan: await snapshotter.planRevert(turns),
    };
  }

  async undo(
    plan: UndoPlan,
    removedHistory?: ChatHistoryItem[],
    historyAtUndo?: readonly ChatHistoryItem[],
  ): Promise<RestoreResult> {
    const snapshotter = this.requireSnapshotter();
    const keptHistory = (removed?: ChatHistoryItem[]) => {
      if (!historyAtUndo) return undefined;
      return removed
        ? historyAtUndo.slice(0, historyAtUndo.length - removed.length)
        : [...historyAtUndo];
    };
    const pushRedo = (redoTree: string, history?: ChatHistoryItem[]) => {
      this.redoStack.push({
        targets: plan.plan.targets.map((t) => ({ ...t, tree: redoTree })),
        removedHistory: history,
        keptHistory: keptHistory(history),
      });
      this.setState({ canRedo: true });
    };
    try {
      const result = await snapshotter.restore(plan.plan.targets);
      pushRedo(result.redoTree, removedHistory);
      return result;
    } catch (error) {
      // On a partial restore, the conversation hasn't been removed.
      if (error instanceof RestoreError) pushRedo(error.redoTree);
      throw error;
    }
  }

  async redo(): Promise<
    { result: RestoreResult; removedHistory?: ChatHistoryItem[] } | undefined
  > {
    const snapshotter = this.requireSnapshotter("Redo");
    const entry = this.redoStack.pop();
    if (!entry) return undefined;
    try {
      const result = await snapshotter.restore(entry.targets);
      return { result, removedHistory: entry.removedHistory };
    } catch (error) {
      this.redoStack.push(entry);
      throw error;
    } finally {
      this.setState({ canRedo: this.redoStack.length > 0 });
    }
  }

  clearRedo(): void {
    if (this.redoStack.length === 0) return;
    this.redoStack = [];
    this.setState({ canRedo: false });
  }

  /** Redo is only safe while the conversation is still the one undo left. */
  matchesRedoHistory(history: readonly ChatHistoryItem[]): boolean {
    const entry = this.redoStack.at(-1);
    if (!entry) return false;
    const kept = entry.keptHistory;
    if (!kept) return true;
    // The terminal UI appends a system notice after undo. Compact replaces
    // the conversation, so extra non-system messages still refuse redo.
    if (history.length < kept.length) return false;
    return (
      kept.every(
        (item, i) =>
          isDeepStrictEqual(item.message, history[i].message) &&
          item.conversationSummary === history[i].conversationSummary,
      ) &&
      history.slice(kept.length).every((item) => item.message.role === "system")
    );
  }

  private turnsFrom(
    history: readonly ChatHistoryItem[],
    fromIndex: number,
  ): TurnSnapshot[] {
    const turns: TurnSnapshot[] = [];
    for (let i = fromIndex; i < history.length; i++) {
      const turn = this.turnSnapshot(history[i]);
      if (turn) turns.push(turn);
    }
    return turns;
  }

  private turnSnapshot(
    item: ChatHistoryItem | undefined,
  ): TurnSnapshot | undefined {
    if (!item || item.message.role !== "user" || !this.snapshotter) {
      return undefined;
    }
    const root = item.checkpoint?.roots.find(
      (r) => r.root === this.snapshotter?.toplevel,
    );
    return root
      ? {
          start: root.start,
          end: root.end,
          files: root.files,
          written: root.written,
        }
      : undefined;
  }

  offMessage(action: "Undo" | "Redo"): string {
    return `${action} is off: ${describeReason(this.currentState.reason)}.`;
  }

  private requireSnapshotter(action: "Undo" | "Redo" = "Undo"): Snapshotter {
    if (!this.snapshotter) throw new Error(this.offMessage(action));
    return this.snapshotter;
  }
}

function describeReason(reason: string | undefined): string {
  switch (reason) {
    case "not-a-git-repo":
      return "this folder isn't a git repository";
    case "git-not-found":
      return "git isn't installed";
    case "git-too-old":
      return "git 2.26 or later is needed";
    case "starting":
      return "snapshots are still being set up; try again in a moment";
    case "off":
      return "snapshots are turned off (--no-snapshots or NEXTCLI_SNAPSHOTS=0)";
    default:
      return "snapshots couldn't be set up";
  }
}
