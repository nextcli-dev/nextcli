/** Commands available over the wire. Never discover commands in attach's cwd. */
export const attachCommands = {
  help: "Show commands and keyboard shortcuts",
  clear: "Start a new chat",
  info: "Show server and session information",
  model: "Switch models",
  config: "Switch configuration",
  mcp: "Manage MCP connections",
  mode: "Select a permission mode",
  plan: "Switch to plan mode",
  auto: "Switch to auto mode",
  normal: "Switch to normal mode",
  init: "Create or update the project agent file",
  compact: "Summarize the conversation",
  context: "Show what fills the context window",
  resume: "Resume a chat in this workspace",
  fork: "Show how to fork this chat on the server",
  title: "Set the session title",
  rename: "Rename this session",
  undo: "Preview and restore the last turn",
  redo: "Reapply the last undone turn",
  jobs: "View or stop background subagents",
  diff: "Show git diff against main branch",
  exit: "Shut down the serve session and exit",
};

export interface CommandMenu {
  title: string;
  choices: {
    label: string;
    value: string;
    description?: string;
    selected?: boolean;
  }[];
}

export type CommandResult =
  | CommandMenu
  | { message: string }
  | { report: string }
  | { jobs: true };
