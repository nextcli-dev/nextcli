import { HistoryManager } from "@nextcli/context/sessions";

import type { Session } from "../index.js";
import type { ListHistoryOptions } from "../protocol/core.js";

import {
  getSessionFilePath,
  getSessionJournalPath,
  getSessionsFolderPath,
  getSessionsListPath,
} from "./paths.js";

const manager = new HistoryManager({
  folder: getSessionsFolderPath,
  file: getSessionFilePath,
  journal: getSessionJournalPath,
  listFile: getSessionsListPath,
});

const historyManager = {
  list(options: ListHistoryOptions) {
    return manager.list(options);
  },
  delete(sessionId: string) {
    manager.delete(sessionId);
  },
  clearAll() {
    manager.clearAll();
  },
  load(sessionId: string): Session {
    return manager.load(sessionId) as Session;
  },
  save(session: Session) {
    manager.save(session);
  },
};

export default historyManager;
