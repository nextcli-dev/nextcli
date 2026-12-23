/**
 * What codebase embeddings and @docs left on disk. Finding and deleting it
 * lives in @nextcli/local-state and never creates index.sqlite. This file
 * keeps the IDE's confirmation.
 */
import {
  findLegacyEmbeddingsData,
  formatBytes,
  removeLegacyEmbeddingsData,
  type LegacyEmbeddingsData,
} from "@nextcli/local-state/legacy-cleanup";

import type { IDE } from "../index.js";
import { GlobalContext } from "../util/GlobalContext.js";

export {
  findLegacyEmbeddingsData,
  formatBytes,
  removeLegacyEmbeddingsData,
  type LegacyEmbeddingsData,
};

export const LEGACY_CLEANUP_DELETE = "Delete";
export const LEGACY_CLEANUP_KEEP = "Keep";
export const LEGACY_CLEANUP_NEVER = "Don't show again";

/**
 * Offers to delete the legacy data. On start-up (`fromCommand` false) it
 * shows only when there is data and the user hasn't chosen "Don't show
 * again"; from the command it always answers, even when there is nothing.
 */
export async function offerLegacyEmbeddingsCleanup(
  ide: IDE,
  { fromCommand }: { fromCommand: boolean },
): Promise<void> {
  const globalContext = new GlobalContext();
  if (
    !fromCommand &&
    globalContext.get("hasDismissedLegacyEmbeddingsCleanup")
  ) {
    return;
  }

  const found = await findLegacyEmbeddingsData();
  if (!found) {
    if (fromCommand) {
      void ide.showToast("info", "No legacy index data found.");
    }
    return;
  }

  const buttons = [LEGACY_CLEANUP_DELETE, LEGACY_CLEANUP_KEEP];
  if (!fromCommand) {
    buttons.push(LEGACY_CLEANUP_NEVER);
  }
  const choice = await ide.showToast(
    "info",
    `NextCLI no longer uses embeddings. Old codebase index and @docs data takes ${formatBytes(found.totalBytes)} in ~/.continue/index. Delete it? Only versions 1.6.7 and earlier can use it.`,
    ...buttons,
  );

  if (choice === LEGACY_CLEANUP_DELETE) {
    await removeLegacyEmbeddingsData();
    void ide.showToast(
      "info",
      `Deleted the old index data (${formatBytes(found.totalBytes)}).`,
    );
  } else if (choice === LEGACY_CLEANUP_NEVER) {
    globalContext.update("hasDismissedLegacyEmbeddingsCleanup", true);
  }
}
