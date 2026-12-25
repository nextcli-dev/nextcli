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
  // A child can change what the calls beside it act on, and it asks through
  // the run's one prompt, so nothing may run beside it, another child included
  runsAlone: true,
  parameters: SUBAGENT_TOOL_PARAMETERS,
  run: async () => "",
};
