import * as fs from "fs";

import { ContinueError, ContinueErrorReason } from "@nextcli/tool-logic";

import { beforeFileWrite } from "../undo/beforeFileWrite.js";

/**
 * Writes `after`, unless the file no longer holds `before`: what it held when
 * the call was prepared, undefined for no file. The user, another call of the
 * same response or another agent may have written it since, and that change
 * would be lost.
 */
export async function writeIfUnchanged(
  filePath: string,
  before: string | undefined,
  after: string,
): Promise<void> {
  await beforeFileWrite([filePath]);
  // No await from here on, or another call could write in between
  const current = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, "utf-8")
    : undefined;
  if (current !== before) {
    throw new ContinueError(
      ContinueErrorReason.FileWriteError,
      `Nothing was written: ${filePath} changed after this call was prepared. Read it again, then redo the change.`,
    );
  }
  fs.writeFileSync(filePath, after, "utf-8");
}
