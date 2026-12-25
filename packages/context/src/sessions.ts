import * as fs from "node:fs";

import { forgetJournal, syncJournal } from "./archive/index.js";
import { NEW_SESSION_TITLE } from "./sessionId.js";

export interface SessionPaths {
  folder(): string;
  file(sessionId: string): string;
  journal(sessionId: string): string | undefined;
  listFile(): string;
}

export interface ListHistoryOptions {
  offset?: number;
  limit?: number;
  workspaceDirectory?: string;
}

export interface SessionMetadata {
  sessionId: string;
  title: string;
  dateCreated: string;
  workspaceDirectory: string;
  messageCount?: number;
}

/** The fields both hosts write into a session file. */
export interface SavedSession {
  sessionId: string;
  title: string;
  workspaceDirectory: string;
  history: any[];
  mode?: string;
  chatModelTitle?: string | null;
  usage?: unknown;
}

function safeParseArray<T>(
  value: string,
  errorMessage = "Error parsing array",
): T[] | undefined {
  try {
    return JSON.parse(value) as T[];
  } catch (e: any) {
    console.warn(`${errorMessage}: ${e}`);
    return undefined;
  }
}

/**
 * The history without each model call's prompt. The prompt is the whole
 * conversation again, so earlier versions' sessions held hundreds of MB of
 * them. Both load and save drop it: cn --resume and /import read session
 * files without load. A file can hold anything, so entries that aren't
 * objects stay as they are: a throw here would load the session empty. A
 * history that isn't an array becomes an empty one, as callers spread it.
 */
export function withoutPrompts(
  history: SavedSession["history"],
): SavedSession["history"] {
  if (!Array.isArray(history)) {
    return [];
  }
  return history.map((item) =>
    Array.isArray(item?.promptLogs)
      ? {
          ...item,
          promptLogs: item.promptLogs.map((log: any) => {
            if (!log || typeof log !== "object") {
              return log;
            }
            const { prompt, ...rest } = log;
            return rest;
          }),
        }
      : item,
  );
}

/** Transcripts whose last write failed, so each failure is reported once. */
const failingTranscripts = new Set<string>();

function writeTranscript(
  session: SavedSession,
  history: SavedSession["history"],
  sessionFile: string,
  paths: SessionPaths,
) {
  const journal = paths.journal(session.sessionId);
  if (!journal) {
    return;
  }
  try {
    syncJournal(journal, history, {
      sessionFile,
      workspace: session.workspaceDirectory,
    });
    failingTranscripts.delete(journal);
  } catch (e) {
    if (!failingTranscripts.has(journal)) {
      failingTranscripts.add(journal);
      console.warn(`Couldn't write the session transcript ${journal}: ${e}`);
    }
  }
}

export class HistoryManager {
  constructor(private readonly paths: SessionPaths) {}

  list(options: ListHistoryOptions): SessionMetadata[] {
    const filepath = this.paths.listFile();
    if (!fs.existsSync(filepath)) {
      return [];
    }
    const content = fs.readFileSync(filepath, "utf8");
    let sessions = safeParseArray<SessionMetadata>(content) ?? [];
    sessions = sessions
      .filter((session: any) => typeof session.session_id !== "string")
      .reverse();

    if (options.workspaceDirectory) {
      const target = options.workspaceDirectory.toLowerCase();
      sessions = sessions.filter(
        (session) =>
          typeof session.workspaceDirectory === "string" &&
          session.workspaceDirectory.toLowerCase() === target,
      );
    }

    if (options.limit) {
      const offset = options.offset || 0;
      sessions = sessions.slice(offset, offset + options.limit);
    }
    return sessions;
  }

  delete(sessionId: string) {
    const journal = this.paths.journal(sessionId);
    if (journal) {
      forgetJournal(journal);
      fs.rmSync(journal, { force: true });
    }

    const sessionFile = this.paths.file(sessionId);
    if (!fs.existsSync(sessionFile)) {
      throw new Error(`Session file ${sessionFile} does not exist`);
    }
    fs.unlinkSync(sessionFile);
    // cn keeps a session's subagent transcripts in `<id>.subagents/` next to it
    if (sessionFile.endsWith(".json")) {
      fs.rmSync(`${sessionFile.slice(0, -".json".length)}.subagents`, {
        recursive: true,
        force: true,
      });
    }

    const sessionsListFile = this.paths.listFile();
    const sessionsListRaw = fs.readFileSync(sessionsListFile, "utf-8");
    let sessionsList =
      safeParseArray<SessionMetadata>(
        sessionsListRaw,
        "Error parsing sessions.json",
      ) ?? [];
    sessionsList = sessionsList.filter(
      (session) => session.sessionId !== sessionId,
    );
    fs.writeFileSync(
      sessionsListFile,
      JSON.stringify(sessionsList, undefined, 2),
    );
  }

  clearAll() {
    forgetJournal();
    fs.rmSync(this.paths.folder(), { recursive: true, force: true });
  }

  load(sessionId: string): SavedSession {
    try {
      const sessionFile = this.paths.file(sessionId);
      if (!fs.existsSync(sessionFile)) {
        throw new Error(`Session file ${sessionFile} does not exist`);
      }
      const session: SavedSession = JSON.parse(
        fs.readFileSync(sessionFile, "utf8"),
      );
      session.sessionId = sessionId;
      session.history = withoutPrompts(session.history);
      return session;
    } catch (e) {
      console.log(`Error loading session: ${e}`);
      return {
        history: [],
        title: NEW_SESSION_TITLE,
        workspaceDirectory: "",
        sessionId,
      };
    }
  }

  save(session: SavedSession) {
    const orderedSession: SavedSession = {
      sessionId: session.sessionId,
      title: session.title,
      workspaceDirectory: session.workspaceDirectory,
      history: withoutPrompts(session.history),
    };
    if (session.mode) {
      orderedSession.mode = session.mode;
    }
    if (session.chatModelTitle !== undefined) {
      orderedSession.chatModelTitle = session.chatModelTitle;
    }
    if (session.usage !== undefined) {
      orderedSession.usage = session.usage;
    }

    const sessionFile = this.paths.file(session.sessionId);
    writeTranscript(session, orderedSession.history, sessionFile, this.paths);
    fs.writeFileSync(sessionFile, JSON.stringify(orderedSession, undefined, 2));

    const sessionsListFilePath = this.paths.listFile();
    try {
      const rawSessionsList = fs.readFileSync(sessionsListFilePath, "utf-8");
      let sessionsList: SessionMetadata[];
      try {
        sessionsList = JSON.parse(rawSessionsList);
      } catch (e) {
        if (rawSessionsList.trim() === "") {
          fs.writeFileSync(sessionsListFilePath, JSON.stringify([]));
          sessionsList = [];
        } else {
          throw e;
        }
      }

      let found = false;
      const messageCount = session.history.filter(
        (item) => item.message?.role === "assistant",
      ).length;
      for (const sessionMetadata of sessionsList) {
        if (sessionMetadata.sessionId === session.sessionId) {
          sessionMetadata.title = session.title;
          sessionMetadata.workspaceDirectory = session.workspaceDirectory;
          sessionMetadata.messageCount = messageCount;
          found = true;
          break;
        }
      }

      if (!found) {
        sessionsList.push({
          sessionId: session.sessionId,
          title: session.title,
          dateCreated: String(Date.now()),
          workspaceDirectory: session.workspaceDirectory,
          messageCount,
        });
      }

      fs.writeFileSync(
        sessionsListFilePath,
        JSON.stringify(sessionsList, undefined, 2),
      );
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(
          `It looks like there is a JSON formatting error in your sessions.json file (${sessionsListFilePath}). Please fix this before creating a new session.`,
        );
      }
      throw new Error(
        `It looks like there is a validation error in your sessions.json file (${sessionsListFilePath}). Please fix this before creating a new session. Error: ${error}`,
      );
    }
  }
}
