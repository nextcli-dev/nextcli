import {
  CLI_SUBAGENT_TOOL_NAME,
  parseSubagentResult,
  splitSubagentReports,
  SubagentStatus,
} from "@nextcli/subagent";
import { Box, Text } from "ink";
import React from "react";

import { ToolResultSummary } from "../ToolResultSummary.js";

/** The message that hands the main agent its background subagents' reports */
export function SubagentReports({ text }: { text: string }) {
  return (
    <Box flexDirection="column">
      {splitSubagentReports(text).map((report) => {
        const { id, name, task, status } = parseSubagentResult(report);
        return (
          <Box key={id} flexDirection="column" marginBottom={1}>
            <Text>
              <Text color={status === SubagentStatus.Failed ? "red" : "green"}>
                ●
              </Text>{" "}
              Report of {name} ({task})
            </Text>
            <Box marginLeft={2}>
              <ToolResultSummary
                toolName={CLI_SUBAGENT_TOOL_NAME}
                content={report}
              />
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}
