import { CLI_ASK_QUESTION_TOOL_NAME } from "@nextcli/ask-question";
import {
  CLI_STOP_SUBAGENT_TOOL_NAME,
  CLI_SUBAGENT_TOOL_NAME,
} from "@nextcli/subagent";

/**
 * Static list of built-in tool names.
 * Kept separate from allBuiltIns.ts to avoid circular dependency:
 * ToolPermissionService -> allBuiltIns -> runTerminalCommand -> services/index -> ToolPermissionService
 *
 * When adding a new built-in tool, update both this list and ALL_BUILT_IN_TOOLS in allBuiltIns.ts.
 */
export const BUILT_IN_TOOL_NAMES = [
  CLI_ASK_QUESTION_TOOL_NAME,
  "Edit",
  "Exit",
  "Fetch",
  "List",
  "MultiEdit",
  "Read",
  "ReadHistory",
  "ReportFailure",
  "Bash",
  "Search",
  "SearchHistory",
  "Status",
  CLI_SUBAGENT_TOOL_NAME,
  CLI_STOP_SUBAGENT_TOOL_NAME,
  "Skills",
  "UploadArtifact",
  "Diff",
  "Checklist",
  "Write",
] as const;
