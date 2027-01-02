import { Command, InvalidArgumentError, Option } from "commander";

import { LOG_LEVELS } from "./util/logger.js";

/** Every effort level any model accepts; each model supports a subset */
export const EFFORT_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Parses --effort: a known level, in any case */
export function parseEffortOption(value: string): string {
  const level = value.trim().toLowerCase();
  if (!EFFORT_LEVELS.includes(level)) {
    throw new InvalidArgumentError(
      `Unknown effort "${value}". Use one of: ${EFFORT_LEVELS.join(", ")}.`,
    );
  }
  return level;
}

// Function to add common options to any command
export function addCommonOptions(command: Command): Command {
  return command
    .option(
      "--config <path>",
      "Configuration file for the assistant (can be a file path or hub slug)",
    )
    .option(
      "--org <slug>",
      "Organization slug to use for this session (supported only in headless mode)",
    )
    .option("--readonly", "Start in plan mode (read-only tools)")
    .option("--auto", "Start in auto mode (all tools allowed)")
    .option("--verbose", "Same as --log-level debug")
    .addOption(
      new Option(
        "--log-level <level>",
        "How much to write to ~/.continue/logs/cn.log (default: info, or NEXTCLI_LOG_LEVEL)",
      ).choices(LOG_LEVELS),
    )
    .option("--beta-status-tool", "Enable beta status tool")
    .option(
      "--rule <rule>",
      "Add a rule (can be a file path, hub slug, or string content). Can be specified multiple times.",
      (value: string, previous: string[] | undefined) => {
        const array = Array.isArray(previous) ? previous : [];
        array.push(value);
        return array;
      },
      [] as string[],
    )
    .option(
      "--mcp <slug>",
      "Add an MCP server from the hub (slug in format 'owner/package'). Can be specified multiple times.",
      (value: string, previous: string[] | undefined) => {
        const array = Array.isArray(previous) ? previous : [];
        array.push(value);
        return array;
      },
      [] as string[],
    )
    .option(
      "--model <slug>",
      "Add a model from the hub (slug in format 'owner/package'). Can be specified multiple times.",
      (value: string, previous: string[] | undefined) => {
        const array = Array.isArray(previous) ? previous : [];
        array.push(value);
        return array;
      },
      [] as string[],
    )
    .option(
      "--prompt <prompt>",
      "Add to the initial user message (can be a file path, hub slug, or string content). Can be specified multiple times.",
      (value: string, previous: string[] | undefined) => {
        const array = Array.isArray(previous) ? previous : [];
        array.push(value);
        return array;
      },
      [] as string[],
    )
    .option(
      "--allow <tool>",
      "Allow specified tool (overrides default policies). Can be specified multiple times.",
      (value: string, previous: string[] | undefined) => {
        const array = Array.isArray(previous) ? previous : [];
        array.push(value);
        return array;
      },
      [] as string[],
    )
    .option(
      "--ask <tool>",
      "Ask for permission before using specified tool (overrides default policies). Can be specified multiple times.",
      (value: string, previous: string[] | undefined) => {
        const array = Array.isArray(previous) ? previous : [];
        array.push(value);
        return array;
      },
      [] as string[],
    )
    .option(
      "--exclude <tool>",
      "Exclude specified tool from use (overrides default policies). Can be specified multiple times.",
      (value: string, previous: string[] | undefined) => {
        const array = Array.isArray(previous) ? previous : [];
        array.push(value);
        return array;
      },
      [] as string[],
    )
    .option(
      "--confine-reads",
      "Let Read, List, Diff and Search open only paths inside the working directory. Shell commands are not confined",
    )
    .option(
      "--pass-env <name>",
      "Keep a secret-like environment variable (API key, token, password) for shell commands, which run without them by default. Can be specified multiple times.",
      (value: string, previous: string[] | undefined) => {
        const array = Array.isArray(previous) ? previous : [];
        array.push(value);
        return array;
      },
      [] as string[],
    )
    .option(
      "--allow-private-fetch",
      "Let the Fetch tool reach localhost and private network addresses (cloud metadata addresses stay blocked)",
    )
    .option(
      "--no-snapshots",
      "Don't snapshot the work tree around each turn, which turns off /undo and /redo (also NEXTCLI_SNAPSHOTS=0)",
    )
    .option(
      "--trust-workspace",
      "Trust this folder for this run, so its .env and .continue/.env load. Never use it on code you haven't read, such as a pull request in CI",
    )
    .option(
      "--agent <slug>",
      "Load agent file from the hub (slug in format 'owner/package')",
    )
    .option(
      "--max-turns <n>",
      "Model calls allowed in one run; the last one gives a final answer without tools (default 100)",
    )
    .option(
      "--max-session-tokens <n>",
      "Tokens allowed in one run; near the limit the model gives a final answer (off by default)",
    )
    .option(
      "--max-cost <usd>",
      "US dollars allowed in one run; near the limit the model gives a final answer (off by default)",
    )
    .option(
      "--max-time <seconds>",
      "Seconds cn may run; near the limit the model gives a final answer (off by default)",
    )
    .option(
      "--max-subagents <n>",
      "Subagents that run at the same time; further ones wait. 1 runs them one after the other (default 4, also NEXTCLI_MAX_SUBAGENTS)",
    )
    .option(
      "--effort <level>",
      "Effort level for this run, for example low, medium or high (see the model menu)",
      parseEffortOption,
    );
}

// Function to merge parent options into subcommand options
export function mergeParentOptions(parentCommand: Command, options: any): any {
  const parentOpts = parentCommand.opts();
  const mergedOptions = { ...options };

  // List of options to inherit from parent if not present in subcommand
  const inheritableOptions = [
    "config",
    "org",
    "readonly",
    "auto",
    "tools",
    "verbose",
    "rule",
    "mcp",
    "model",
    "prompt",
    "allow",
    "ask",
    "exclude",
    "confineReads",
    "passEnv",
    "allowPrivateFetch",
    "snapshots",
    "agent",
    "maxTurns",
    "maxSessionTokens",
    "maxCost",
    "maxTime",
    "maxSubagents",
    "effort",
  ];

  for (const optName of inheritableOptions) {
    if (
      parentOpts[optName] !== undefined &&
      mergedOptions[optName] === undefined
    ) {
      mergedOptions[optName] = parentOpts[optName];
    }
  }

  return mergedOptions;
}
