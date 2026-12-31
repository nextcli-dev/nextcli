import {
  CLI_SUBAGENT_TOOL_NAME,
  SUBAGENT_TOOL_DESCRIPTION,
  SUBAGENT_TOOL_PARAMETERS,
} from "@nextcli/subagent";

import { Tool } from "../tools/types.js";

export const SUBAGENT_TOOL_META: Tool = {
  name: CLI_SUBAGENT_TOOL_NAME,
  displayName: CLI_SUBAGENT_TOOL_NAME,
  description: SUBAGENT_TOOL_DESCRIPTION,
  readonly: false,
  isBuiltIn: true,
  // A child can change the files the calls beside it were prepared from.
  // Another child prepares its calls as it goes.
  runsApart: true,
  parameters: SUBAGENT_TOOL_PARAMETERS,
  run: async () => "",
};
