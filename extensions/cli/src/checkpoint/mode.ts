import { logger } from "../util/logger.js";

/** How the context window is freed when it fills up */
export enum CompactionMode {
  /** One summary replaces the whole conversation */
  Legacy = "legacy",
  /**
   * The older part is summarized; the newest messages stay as they were (the
   * default)
   */
  Checkpoint = "checkpoint",
}

/** NEXTCLI_COMPACTION's value; anything unknown is checkpoint, with a warning */
export function parseCompactionMode(value: string | undefined): CompactionMode {
  const mode = value?.trim().toLowerCase();
  if (mode === CompactionMode.Legacy) {
    return CompactionMode.Legacy;
  }
  if (mode && mode !== CompactionMode.Checkpoint) {
    logger.warn(
      `Unknown NEXTCLI_COMPACTION value "${value}": using checkpoint compaction (checkpoint or legacy)`,
    );
  }
  return CompactionMode.Checkpoint;
}

let mode: CompactionMode | undefined;

/** The process's compaction mode, read from NEXTCLI_COMPACTION once */
export function compactionMode(): CompactionMode {
  mode ??= parseCompactionMode(process.env.NEXTCLI_COMPACTION);
  return mode;
}

export function isCheckpointMode(): boolean {
  return compactionMode() === CompactionMode.Checkpoint;
}

/** Tests only: read NEXTCLI_COMPACTION again on the next call */
export function resetCompactionMode(): void {
  mode = undefined;
}
