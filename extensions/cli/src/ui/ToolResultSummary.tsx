import path from "path";

import {
  CLI_SUBAGENT_TOOL_NAME,
  isSubagentStarted,
  parseSubagentResult,
  SubagentStatus,
} from "@nextcli/subagent";
import { Box, Text } from "ink";
import React from "react";

import { getToolDisplayName } from "src/tools/index.js";

import { SUBAGENT_WAITING } from "../subagent/slots.js";

import { ColoredDiff } from "./ColoredDiff.js";
import { ChecklistDisplay } from "./components/ChecklistDisplay.js";

const MAX_BASH_OUTPUT_LINES = 4;
const MAX_SUBAGENT_OUTPUT_LINES = 20;

interface ToolResultSummaryProps {
  toolName?: string;
  content: string;
  /** The most of a subagent's lines to show */
  subagentLines?: number;
}

/** The line shown for a Subagent call with no progress or result of its own */
function subagentNotice(content: string): string | undefined {
  if (isSubagentStarted(content)) {
    return "Started in the background";
  }
  return content === SUBAGENT_WAITING ? content : undefined;
}

const ToolResultSummary: React.FC<ToolResultSummaryProps> = ({
  toolName,
  content,
  subagentLines = MAX_SUBAGENT_OUTPUT_LINES,
}) => {
  if (!content) {
    return (
      <Box>
        <Text color="dim">⎿ </Text>
        <Text color="dim"> No output</Text>
      </Box>
    );
  }

  const lines = content.split("\n").length;
  const chars = content.length;
  const displayName = toolName ? getToolDisplayName(toolName) : "Tool";

  // Handle Checklist specially with styled display
  if (toolName === "Checklist") {
    return (
      <Box flexDirection="column">
        <Box marginBottom={1}>
          <Text color="dim">⎿ </Text>
          <Text color="blue">Task List Updated</Text>
        </Box>
        <ChecklistDisplay content={`Task list status:\n${content}`} />
      </Box>
    );
  }

  // Handle Write/Edit/MultiEdit with diff specially
  if (
    (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") &&
    content.includes("Diff:\n")
  ) {
    const diffSection = content.split("Diff:\n")[1];
    if (diffSection) {
      return (
        <Box flexDirection="column">
          <Box>
            <Text color="dim">⎿ </Text>
            <Text color="green">
              {toolName === "Edit"
                ? " File edited successfully"
                : toolName === "MultiEdit"
                  ? " File edited successfully"
                  : " File written successfully"}
            </Text>
          </Box>
          <ColoredDiff diffContent={diffSection} />
        </Box>
      );
    }
  }

  // Handle terminal command output specially
  if (toolName === "Bash") {
    const isStderr = content.startsWith("Stderr:");
    const actualOutput = isStderr ? content.slice(7).trim() : content;
    const outputLines = actualOutput.split("\n");

    if (outputLines.length <= MAX_BASH_OUTPUT_LINES) {
      // Show actual output for MAX_BASH_OUTPUT_LINES lines or fewer
      return (
        <Box flexDirection="column">
          <Box>
            <Text color="dim">⎿ </Text>
            <Text color="dim"> Terminal output:</Text>
          </Box>
          <Box paddingLeft={2}>
            <Text color={isStderr ? "red" : "white"}>
              {actualOutput.trimEnd()}
            </Text>
          </Box>
        </Box>
      );
    } else {
      // Show first MAX_BASH_OUTPUT_LINES lines with ellipsis for more lines
      const firstLines = outputLines.slice(0, MAX_BASH_OUTPUT_LINES).join("\n");
      return (
        <Box flexDirection="column">
          <Box>
            <Text color="dim">⎿ </Text>
            <Text color="dim"> Terminal output:</Text>
          </Box>
          <Box paddingLeft={2}>
            <Text color={isStderr ? "red" : "white"}>
              {firstLines.trimEnd()}
            </Text>
          </Box>
          <Box paddingLeft={2}>
            <Text color="dim">
              ... +{outputLines.length - MAX_BASH_OUTPUT_LINES} lines
            </Text>
          </Box>
        </Box>
      );
    }
  }

  // A running subagent's progress, or its result by how it ended
  if (toolName === CLI_SUBAGENT_TOOL_NAME) {
    const notice = subagentNotice(content);
    if (notice) {
      return (
        <Box>
          <Text color="dim">⎿ </Text>
          <Text color="dim"> {notice}</Text>
        </Box>
      );
    }
    const result = parseSubagentResult(content);
    const failed = result.status === SubagentStatus.Failed;
    const heading =
      result.status === undefined
        ? "Subagent working"
        : result.status === SubagentStatus.Limit && result.limit
          ? `Subagent stopped at the ${result.limit} limit`
          : `Subagent ${result.status}`;
    const reason = failed && result.error ? `: ${result.error}` : "";

    if (!result.text) {
      return (
        <Box>
          <Text color="dim">⎿ </Text>
          <Text color={failed ? "red" : "dim"}>
            {result.status === undefined
              ? ` ${heading}...`
              : ` ${heading}, no output${reason}`}
          </Text>
        </Box>
      );
    }

    const outputLines = result.text.split("\n");
    const hidden = outputLines.length - subagentLines;

    return (
      <Box flexDirection="column">
        <Box>
          <Text color="dim">⎿ </Text>
          <Text color={failed ? "red" : "dim"}>{` ${heading}${reason}:`}</Text>
        </Box>
        {hidden > 0 && (
          <Box paddingLeft={2}>
            <Text color="dim">... +{hidden} lines</Text>
          </Box>
        )}
        <Box paddingLeft={2}>
          <Text>{outputLines.slice(-subagentLines).join("\n").trimEnd()}</Text>
        </Box>
      </Box>
    );
  }

  // Handle all other cases with text summary
  const getSummary = () => {
    // Check if this is a user cancellation first
    if (content === "Permission denied by user") {
      return "Cancelled by user";
    }

    // Check if it was an error
    if (content.startsWith("Error")) {
      const lines = content.split("\n");
      return `Error: ${lines[0]}${lines.length > 1 ? "..." : ""}`;
    }

    // Convert absolute paths to relative paths from workspace root
    const formatPath = (filePath: string) => {
      if (path.isAbsolute(filePath)) {
        const workspaceRoot = process.cwd();
        const relativePath = path.relative(workspaceRoot, filePath);
        return relativePath || filePath;
      }
      return filePath;
    };

    // Handle specific tool output formatting
    switch (toolName) {
      case "Read":
        // Try to extract file path from content if it contains line numbers
        if (content.includes("→")) {
          const pathMatch = content.match(/^(.+?):/);
          const filePath = pathMatch ? pathMatch[1] : "file";
          return `${displayName} ${formatPath(filePath)} (${lines} lines)`;
        }
        return `${displayName} tool output (${lines} lines)`;

      case "Write":
        return content.includes("Successfully created file")
          ? "File created successfully"
          : "File updated successfully";

      case "Edit":
        return "File edited successfully";

      case "MultiEdit":
        return "File edited successfully";

      case "List":
        return `Listed ${lines} ${lines === 1 ? "item" : "items"}`;

      case "Search":
        return `Found ${lines} ${lines === 1 ? "match" : "matches"}`;

      case "Diff":
        return `Diff output (${lines} lines)`;

      default:
        // Fallback for all tools using display name
        if (chars > 1000) {
          return `${displayName} output: ${lines} lines, ${chars} characters`;
        } else if (lines > 10) {
          return `${displayName} output: ${lines} lines`;
        } else {
          return content.slice(0, 100) + (content.length > 100 ? "..." : "");
        }
    }
  };

  return (
    <Box>
      <Text color="dim">⎿ </Text>
      <Text color="dim"> {getSummary()}</Text>
    </Box>
  );
};

export { ToolResultSummary };
