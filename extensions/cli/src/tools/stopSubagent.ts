import {
  CLI_STOP_SUBAGENT_TOOL_NAME,
  STOP_SUBAGENT_TOOL_DESCRIPTION,
  STOP_SUBAGENT_TOOL_PARAMETERS,
} from "@nextcli/subagent";

import { runningSubagents, stopSubagent } from "../subagent/background.js";

import { Tool } from "./types.js";

/** Offered with a Subagent tool that can run subagents in the background */
export const stopSubagentTool: Tool = {
  name: CLI_STOP_SUBAGENT_TOOL_NAME,
  displayName: CLI_STOP_SUBAGENT_TOOL_NAME,
  description: STOP_SUBAGENT_TOOL_DESCRIPTION,
  readonly: true,
  isBuiltIn: true,
  parameters: STOP_SUBAGENT_TOOL_PARAMETERS,
  run: async ({ id }: { id: string }) => {
    const report = await stopSubagent(id);
    if (report === undefined) {
      const running = runningSubagents().map((subagent) => subagent.id);
      throw new Error(
        `No background subagent ${id}, or its report was already given. ${running.length > 0 ? `Running: ${running.join(", ")}` : "None is running."}`,
      );
    }
    return report;
  },
};
