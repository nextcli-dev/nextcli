import { logger } from "../util/logger.js";

/** How the context window is freed when it fills up */
export enum CompactionMode {
  /** One summary replaces the whole conversation (the default) */
  Legacy = "legacy",
  /** The older part is summarized; the newest messages stay as they were */
  Checkpoint = "checkpoint",
}

/** NEXTCLI_COMPACTION's value; anything unknown is legacy, with a warning */
export function parseCompactionMode(value: string | undefined): CompactionMode {
  const mode = value?.trim().toLowerCase();
  if (!mode || mode === CompactionMode.Legacy) {
    return CompactionMode.Legacy;
  }
  if (mode === CompactionMode.Checkpoint) {
    return CompactionMode.Checkpoint;
  }
  logger.warn(
    `Unknown NEXTCLI_COMPACTION value "${value}": using legacy compaction (checkpoint or legacy)`,
  );
  return CompactionMode.Legacy;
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
