import type { AssistantConfig } from "../services/types.js";
import {
  getSkillSlashCommandName,
  loadMarkdownSkills,
} from "../util/loadMarkdownSkills.js";

// Export command functions
export { chat } from "./chat.js";
export { listSessionsCommand } from "./ls.js";
export { review } from "./review.js";
export { serve } from "./serve.js";

export interface SlashCommand {
  name: string;
  description: string;
  category: "system" | "assistant";
}

export interface SystemCommand extends SlashCommand {
  category: "system";
}

// Central definition of all system slash commands
export const SYSTEM_SLASH_COMMANDS: SystemCommand[] = [
  {
    name: "help",
    description: "Show help message",
    category: "system",
  },
  {
    name: "clear",
    description: "Clear the chat history",
    category: "system",
  },
  {
    name: "update",
    description: "Update the NextCLI CLI",
    category: "system",
  },
  {
    name: "info",
    description: "Show session information",
    category: "system",
  },
  {
    name: "model",
    description: "Switch models and change model settings (experimental)",
    category: "system",
  },
  {
    name: "config",
    description: "Switch configuration",
    category: "system",
  },
  {
    name: "mcp",
    description: "Manage MCP server connections",
    category: "system",
  },
  {
    name: "init",
    description: "Create AGENTS.md, or update the existing agent file",
    category: "system",
  },
  {
    name: "compact",
    description: "Summarize chat history into a compact form",
    category: "system",
  },
  {
    name: "context",
    description: "Show what fills the context window",
    category: "system",
  },
  {
    name: "resume",
    description: "Resume a previous chat session",
    category: "system",
  },
  {
    name: "undo",
    description:
      "Undo the last turn: put files back and remove it from the chat",
    category: "system",
  },
  {
    name: "redo",
    description: "Re-apply the turn you just undid",
    category: "system",
  },
  {
    name: "fork",
    description: "Start a forked chat session from the current history",
    category: "system",
  },
  {
    name: "title",
    description: "Set the title for the current session",
    category: "system",
  },
  {
    name: "rename",
    description: "Rename the current session",
    category: "system",
  },
  {
    name: "exit",
    description: "Exit the chat",
    category: "system",
  },
  {
    name: "jobs",
    description: "List background jobs and subagents, and stop them",
    category: "system",
  },
  {
    name: "sessions",
    description: "Show all chat sessions",
    category: "system",
  },
  {
    name: "skills",
    description: "List all available skills",
    category: "system",
  },
  {
    name: "import-skill",
    description: "Import a skill from a URL or name into ~/.continue/skills",
    category: "system",
  },
  {
    name: "export",
    description: "Export a session to JSON file",
    category: "system",
  },
  {
    name: "import",
    description: "Import a session from JSON file",
    category: "system",
  },
];

export const REMOTE_MODE_SLASH_COMMANDS: SlashCommand[] = [
  {
    name: "exit",
    description: "Exit the remote environment",
    category: "system",
  },
  {
    name: "diff",
    description: "Show the current diff from the remote environment",
    category: "system",
  },
  {
    name: "apply",
    description: "Apply the current diff to the local working tree",
    category: "system",
  },
];

/**
 * Get all available slash commands including system commands and assistant prompts
 */
export async function getAllSlashCommands(
  assistant: AssistantConfig,
  options: { isRemoteMode?: boolean } = {},
): Promise<SlashCommand[]> {
  const { isRemoteMode = false } = options;

  // In remote mode, only show the exit command
  if (isRemoteMode) {
    return REMOTE_MODE_SLASH_COMMANDS;
  }

  // All system commands are available
  const systemCommands = SYSTEM_SLASH_COMMANDS;

  // Get assistant prompt commands
  const assistantCommands: SlashCommand[] =
    assistant?.prompts?.map((prompt) => ({
      name: prompt?.name || "",
      description: prompt?.description || "",
      category: "assistant" as const,
    })) || [];

  // Get invokable rule commands
  const invokableRuleCommands = getInvokableRuleSlashCommands(assistant);

  // Get skill commands
  const skillCommands = await getSkillSlashCommands();

  return [
    ...systemCommands,
    ...assistantCommands,
    ...invokableRuleCommands,
    ...skillCommands,
  ];
}

/**
 * Get assistant prompt commands only
 */
export function getAssistantSlashCommands(
  assistant: AssistantConfig,
): SlashCommand[] {
  return (
    assistant?.prompts?.map((prompt) => ({
      name: prompt?.name || "",
      description: prompt?.description || "",
      category: "assistant" as const,
    })) || []
  );
}

/**
 * Get invokable rule commands from assistant config
 */
export function getInvokableRuleSlashCommands(
  assistant: AssistantConfig,
): SlashCommand[] {
  if (!assistant?.rules) {
    return [];
  }

  return assistant.rules
    .filter((rule) => {
      // Handle both string rules and rule objects
      if (!rule || typeof rule === "string") {
        return false;
      }
      // Only include rules with invokable: true
      return rule.invokable === true;
    })
    .map((rule) => {
      // TypeScript now knows rule is an object with invokable: true
      const ruleObj = rule as any;
      return {
        name: ruleObj.name || "",
        description: ruleObj.description || "",
        category: "assistant" as const,
      };
    });
}

/**
 * Get skill-based slash commands from Markdown skills
 */
export async function getSkillSlashCommands(): Promise<SlashCommand[]> {
  const { skills } = await loadMarkdownSkills();

  return skills.map((skill) => ({
    name: getSkillSlashCommandName(skill),
    description: skill.description,
    category: "assistant" as const,
  }));
}
