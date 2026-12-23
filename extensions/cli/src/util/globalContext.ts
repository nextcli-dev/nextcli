import {
  getGlobalContextFilePath,
  JsonFile,
  salvageGlobalContext,
} from "@nextcli/local-state";

import type { CliModelSettings } from "./modelSettings.js";

/** The keys cn reads and writes. The IDE's keys stay in the file as they are. */
interface CliGlobalContext {
  cliSelectedModel?: string;
  cliModelSettings?: Record<string, CliModelSettings>;
  autoUpdateCli?: boolean;
}

/** The same globalContext.json the IDE writes. Updates replace one key. */
export const globalContext = new JsonFile<CliGlobalContext>(
  getGlobalContextFilePath,
  salvageGlobalContext,
);
