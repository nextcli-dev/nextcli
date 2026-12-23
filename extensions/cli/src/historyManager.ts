import { HistoryManager } from "@nextcli/context/sessions";
import {
  getSessionFilePath,
  getSessionJournalPath,
  getSessionsFolderPath,
  getSessionsListPath,
} from "@nextcli/local-state";

export const historyManager = new HistoryManager({
  folder: getSessionsFolderPath,
  file: getSessionFilePath,
  journal: getSessionJournalPath,
  listFile: getSessionsListPath,
});
