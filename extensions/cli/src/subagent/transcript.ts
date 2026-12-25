import * as fs from "fs";
import * as path from "path";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { isValidSessionId, SESSION_ID_RULE } from "@nextcli/context";

import { getSessionDir } from "../session.js";
import type { SubagentUsage } from "../stream/streamChatResponse.types.js";
import { logger } from "../util/logger.js";

import type { SubagentStatus } from "./result.js";

/** What a subagent's transcript file holds */
export interface SubagentTranscript {
  name: string;
  /** The main session's Subagent call: the file is named after it */
  toolCallId: string;
  parentSessionId: string;
  status: SubagentStatus;
  error?: string;
  startedAt: string;
  endedAt: string;
  usage: SubagentUsage;
  systemMessage: string;
  history: ChatHistoryItem[];
}

/**
 * The folder for a session's subagent transcripts, next to its session file.
 * A folder, not `.json` files: the session list and the history index read
 * the session folder's own `.json` and `.jsonl` files.
 */
export function subagentTranscriptsDir(sessionId: string): string {
  // A resumed session's id comes from its file: `../x` must not leave the
  // folder
  if (!isValidSessionId(sessionId)) {
    throw new Error(
      `Invalid session id ${JSON.stringify(sessionId)}: ${SESSION_ID_RULE}`,
    );
  }
  return path.join(getSessionDir(), `${sessionId}.subagents`);
}

/** A tool-call id as a file name: providers' ids are word characters */
function fileName(toolCallId: string): string {
  return `${toolCallId.replace(/[^\w.-]/g, "_") || "subagent"}.json`;
}

/**
 * Saves a subagent's whole conversation next to the session, written to a
 * temporary file and renamed, so a reader never sees half of it. Returns
 * its path, or undefined when it couldn't be written: the subagent's result
 * doesn't depend on it.
 */
export function writeSubagentTranscript(
  transcript: SubagentTranscript,
): string | undefined {
  let temp: string | undefined;
  try {
    const dir = subagentTranscriptsDir(transcript.parentSessionId);
    const file = path.join(dir, fileName(transcript.toolCallId));
    fs.mkdirSync(dir, { recursive: true });
    temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(transcript, null, 2)}\n`);
    fs.renameSync(temp, file);
    return file;
  } catch (error) {
    logger.warn("Couldn't save the subagent's transcript", {
      toolCallId: transcript.toolCallId,
      error: error instanceof Error ? error.message : String(error),
    });
    if (temp) {
      fs.rmSync(temp, { force: true });
    }
    return undefined;
  }
}
