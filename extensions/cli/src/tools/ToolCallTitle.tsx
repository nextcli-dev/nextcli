import { Text } from "ink";
import React from "react";

import { formatFirstToolArgument } from "./formatters.js";

import { getToolDisplayName } from "./index.js";

/**
 * Formats a tool call with its arguments for display
 * @param toolName The name of the tool
 * @param args The tool arguments
 * @returns A React node with bolded tool name like "<b>ToolName</b>(arg)" or just "<b>ToolName</b>" if no args
 */
export function ToolCallTitle(props: { toolName: string; args?: any }) {
  const { toolName, args } = props;

  const displayName = getToolDisplayName(toolName);

  if (!args || Object.keys(args).length === 0) {
    return <Text bold>{displayName}</Text>;
  }

  // The first argument, if it's a simple one
  const formattedValue = formatFirstToolArgument(args);

  return (
    <Text wrap="truncate">
      <Text bold>{displayName}</Text>({formattedValue})
    </Text>
  );
}
