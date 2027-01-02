import { afterEach, beforeEach } from "vitest";

import { CompactionMode, resetCompactionMode } from "../checkpoint/mode.js";

/** Runs the tests of a file or a describe in this compaction mode */
export function useCompactionMode(mode: CompactionMode): void {
  beforeEach(() => {
    process.env.NEXTCLI_COMPACTION = mode;
    resetCompactionMode();
  });

  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
    resetCompactionMode();
  });
}
