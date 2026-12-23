import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { isValidSessionId, SESSION_ID_RULE } from "@nextcli/context";

export function setConfigFilePermissions(filePath: string): void {
  try {
    if (os.platform() !== "win32") {
      fs.chmodSync(filePath, 0o600);
    }
  } catch (error) {
    console.warn(`Failed to set permissions on ${filePath}:`, error);
  }
}

const CONTINUE_GLOBAL_DIR = (() => {
  const configPath = process.env.CONTINUE_GLOBAL_DIR;
  if (configPath) {
    return path.isAbsolute(configPath)
      ? configPath
      : path.resolve(process.cwd(), configPath);
  }
  return path.join(os.homedir(), ".continue");
})();

/** The home directory, without creating it. */
export function getContinueGlobalDir(): string {
  return CONTINUE_GLOBAL_DIR;
}

export function getContinueGlobalPath(): string {
  const continuePath = CONTINUE_GLOBAL_DIR;
  if (!fs.existsSync(continuePath)) {
    fs.mkdirSync(continuePath);
  }
  return continuePath;
}

export function getSessionsFolderPath(): string {
  const sessionsPath = path.join(getContinueGlobalPath(), "sessions");
  if (!fs.existsSync(sessionsPath)) {
    fs.mkdirSync(sessionsPath);
  }
  return sessionsPath;
}

export function getIndexFolderPath(): string {
  const indexPath = path.join(getContinueGlobalPath(), "index");
  if (!fs.existsSync(indexPath)) {
    fs.mkdirSync(indexPath);
  }
  return indexPath;
}

/** The index folder path. Looking for leftover data does not create it. */
export function getIndexFolderPathUnchecked(): string {
  return path.join(getContinueGlobalDir(), "index");
}

export function getGlobalContextFilePath(): string {
  return path.join(getIndexFolderPath(), "globalContext.json");
}

export function getSessionFilePath(sessionId: string): string {
  if (!isValidSessionId(sessionId)) {
    throw new Error(
      `Invalid session id ${JSON.stringify(sessionId)}: ${SESSION_ID_RULE}`,
    );
  }
  return path.join(getSessionsFolderPath(), `${sessionId}.json`);
}

export function getSessionJournalPath(sessionId: string): string | undefined {
  return isValidSessionId(sessionId)
    ? path.join(getSessionsFolderPath(), `${sessionId}.jsonl`)
    : undefined;
}

export function getSessionsListPath(): string {
  const filepath = path.join(getSessionsFolderPath(), "sessions.json");
  if (!fs.existsSync(filepath)) {
    fs.writeFileSync(filepath, JSON.stringify([]));
  }
  return filepath;
}

export function getIndexSqlitePath(): string {
  return path.join(getIndexFolderPath(), "index.sqlite");
}

/** index.sqlite if it is already on disk. Inspection does not create it. */
export function getExistingIndexSqlitePath(): string | undefined {
  const filepath = path.join(getIndexFolderPathUnchecked(), "index.sqlite");
  return fs.existsSync(filepath) ? filepath : undefined;
}
