import { CLI_SUBAGENT_TOOL_NAME } from "./tool.js";

/** A subagent the Subagent tool can start: from an agent file or a config model */
export interface SubagentDefinition {
  name: string;
  /** Its line in the tool listing: one line, at most 200 characters */
  description: string;
  /** Appended to the child's system prompt */
  prompt: string;
  /** The name of a configured model; without one, the session's model */
  model?: string;
  /** The --readonly ceiling, for this child only */
  readonly: boolean;
  /** The only tools it may use (cn names); without a list, the session's */
  tools?: string[];
  /** Tools it never gets (cn names), besides SUBAGENT_CHILD_EXCLUDED_TOOLS */
  disallowedTools: string[];
  /** Its own cap on model calls, inside the run's limits */
  maxTurns?: number;
  /** It always runs in the background, where the run offers that */
  background?: boolean;
  /** Where it is defined: a file path, or config.yaml */
  source: string;
}

export interface ParsedSubagentFile {
  /** Missing when the file is skipped; a warning says why */
  definition?: SubagentDefinition;
  /** For the user */
  warnings: string[];
  /** For the debug log */
  notes: string[];
}

const DESCRIPTION_MAX_CHARS = 200;
const NAME_MAX_CHARS = 256;

/** Claude Code's tool names, and the cn tools a child gets for each */
const CLAUDE_CODE_TOOLS: Record<string, readonly string[]> = {
  Read: ["Read"],
  Write: ["Write"],
  Bash: ["Bash"],
  // cn offers one of the two, depending on the model
  Edit: ["Edit", "MultiEdit"],
  MultiEdit: ["Edit", "MultiEdit"],
  Grep: ["Search"],
  Glob: ["List"],
  LS: ["List"],
  WebFetch: ["Fetch"],
  TodoWrite: ["Checklist"],
  Skill: ["Skills"],
  BashOutput: ["CheckBackgroundJob"],
};

/** cn tools a definition may name as they are */
const CN_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "Bash",
  "Search",
  "List",
  "Diff",
  "Fetch",
  "Checklist",
  "Skills",
  "CheckBackgroundJob",
]);

/** Tools that start another agent: a subagent can't */
const NESTING_TOOLS = new Set(["Agent", "Task", CLI_SUBAGENT_TOOL_NAME]);

/** Claude Code and Cursor keys that NextCLI doesn't apply */
const IGNORED_KEYS = new Set([
  "hooks",
  "mcpServers",
  "memory",
  "skills",
  "effort",
  "color",
]);

const KNOWN_KEYS = new Set([
  "name",
  "description",
  "tools",
  "disallowedTools",
  "model",
  "readonly",
  "maxTurns",
  "background",
  "is_background",
  "permissionMode",
  "isolation",
]);

/** Permission modes that would give the child more than the session has */
const WIDENING_MODES = new Set(["acceptEdits", "auto", "bypassPermissions"]);

/** The first line of a text, cut to what the tool listing shows */
function listingDescription(text: string): string {
  const line =
    text
      .split("\n")
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  return line.length > DESCRIPTION_MAX_CHARS
    ? `${line.slice(0, DESCRIPTION_MAX_CHARS - 1)}…`
    : line;
}

/** The file's name without its folder and extension */
function nameFromPath(path: string): string {
  const file = path.split(/[/\\]/).pop() ?? "";
  return file.replace(/\.md$/i, "");
}

/** A `tools` value, a comma-separated string or a list, as tool entries */
function toolEntries(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value.map((entry) => entry.trim()).filter(Boolean);
  }
  return undefined;
}

/** `Bash(git *)` as its tool name and whether it has an argument pattern */
function splitEntry(entry: string): { tool: string; pattern: boolean } {
  const open = entry.indexOf("(");
  return open === -1
    ? { tool: entry, pattern: false }
    : { tool: entry.slice(0, open).trim(), pattern: true };
}

function cnTools(tool: string): readonly string[] | undefined {
  return CLAUDE_CODE_TOOLS[tool] ?? (CN_TOOLS.has(tool) ? [tool] : undefined);
}

/**
 * Reads a subagent definition from an agent file: Claude Code's
 * `.claude/agents/*.md` or Cursor's `.cursor/agents/*.md`. The caller splits
 * the file into its YAML frontmatter and its body.
 *
 * A definition can only narrow the session's tools, and whatever is unclear
 * narrows them further: an argument pattern in `tools` leaves the tool out,
 * one in `disallowedTools` denies the whole tool. A file is skipped, with a
 * warning, when it has no description or a bad name or tool list, or when it
 * expects worktree isolation or nesting, which NextCLI doesn't do.
 */
export function parseSubagentFile(file: {
  path: string;
  frontmatter: Record<string, unknown>;
  body: string;
}): ParsedSubagentFile {
  const { path, frontmatter, body } = file;
  const warnings: string[] = [];
  const notes: string[] = [];
  const skip = (reason: string): ParsedSubagentFile => ({
    warnings: [...warnings, `${path}: skipped: ${reason}`],
    notes,
  });

  const name =
    frontmatter.name === undefined ? nameFromPath(path) : frontmatter.name;
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.includes(":") ||
    name.trim().startsWith("-") ||
    name.length > NAME_MAX_CHARS
  ) {
    return skip(
      `its name must be text of at most ${NAME_MAX_CHARS} characters, without ":" and not starting with "-"`,
    );
  }

  const description =
    typeof frontmatter.description === "string"
      ? listingDescription(frontmatter.description)
      : "";
  if (!description) {
    return skip(
      "no description in its frontmatter (missing, or the frontmatter isn't valid YAML)",
    );
  }

  if (frontmatter.isolation === "worktree") {
    return skip("NextCLI doesn't run a subagent in its own worktree");
  }

  let tools: string[] | undefined;
  if (frontmatter.tools !== undefined) {
    const entries = toolEntries(frontmatter.tools);
    if (!entries) {
      return skip("tools must be a comma-separated string or a list");
    }
    const left: string[] = [];
    tools = [];
    for (const entry of entries) {
      const { tool, pattern } = splitEntry(entry);
      if (NESTING_TOOLS.has(tool)) {
        return skip(`tools lists ${tool}, but a subagent can't start agents`);
      }
      const mapped = pattern ? undefined : cnTools(tool);
      if (mapped) {
        tools.push(...mapped.filter((name) => !tools!.includes(name)));
      } else {
        left.push(entry);
      }
    }
    if (left.length) {
      warnings.push(
        `${path}: tools a subagent can't have, left out: ${left.join(", ")}`,
      );
    }
  }

  const disallowedTools: string[] = [];
  if (frontmatter.disallowedTools !== undefined) {
    const entries = toolEntries(frontmatter.disallowedTools);
    if (!entries) {
      return skip("disallowedTools must be a comma-separated string or a list");
    }
    for (const entry of entries) {
      const { tool, pattern } = splitEntry(entry);
      const mapped = cnTools(tool);
      if (!mapped) {
        notes.push(`${path}: disallowedTools: no cn tool ${entry}`);
        continue;
      }
      if (pattern) {
        warnings.push(
          `${path}: disallowedTools: ${entry} denies all of ${tool}; argument patterns aren't supported`,
        );
      }
      disallowedTools.push(
        ...mapped.filter((name) => !disallowedTools.includes(name)),
      );
    }
  }

  let model: string | undefined;
  if (typeof frontmatter.model === "string") {
    const value = frontmatter.model.trim();
    model = value && value !== "inherit" ? value : undefined;
  } else if (frontmatter.model !== undefined) {
    warnings.push(`${path}: model must be text; using the session's model`);
  }

  let readonly = frontmatter.readonly === true;
  const mode = frontmatter.permissionMode;
  if (mode === "plan") {
    readonly = true;
  } else if (typeof mode === "string" && WIDENING_MODES.has(mode)) {
    warnings.push(
      `${path}: permissionMode ${mode} is not applied; the subagent runs under the session's permissions`,
    );
  } else if (mode !== undefined && mode !== "default" && mode !== "dontAsk") {
    notes.push(`${path}: unknown permissionMode ${String(mode)}`);
  }

  let maxTurns: number | undefined;
  if (frontmatter.maxTurns !== undefined) {
    const value = frontmatter.maxTurns;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      maxTurns = value;
    } else {
      warnings.push(
        `${path}: maxTurns must be a whole number above 0; it is ignored`,
      );
    }
  }

  for (const key of Object.keys(frontmatter)) {
    if (IGNORED_KEYS.has(key)) {
      notes.push(`${path}: ${key} is not applied`);
    } else if (!KNOWN_KEYS.has(key)) {
      notes.push(`${path}: unknown key ${key}`);
    }
  }

  return {
    definition: {
      name: name.trim(),
      description,
      prompt: body.trim(),
      model,
      readonly,
      tools,
      disallowedTools,
      maxTurns,
      // Claude Code's key, and Cursor's
      background:
        frontmatter.background === true || frontmatter.is_background === true,
      source: path,
    },
    warnings,
    notes,
  };
}

/**
 * A config.yaml model with the subagent role: its system message is the
 * child's prompt, its first line the listing, and the child runs on it
 */
export function subagentFromConfigModel(model: {
  name: string;
  baseSystemMessage: string;
}): SubagentDefinition {
  return {
    name: model.name,
    description: listingDescription(model.baseSystemMessage),
    prompt: model.baseSystemMessage,
    model: model.name,
    readonly: false,
    disallowedTools: [],
    source: "config.yaml",
  };
}

/**
 * The subagents the tool offers, from sources in the order they are checked:
 * on a name clash the earlier source wins, with a warning. Sorted by name, so
 * the tool listing doesn't change with the order files are read in, which
 * would miss the provider's prompt cache.
 */
export function resolveSubagents(
  sources: readonly (readonly SubagentDefinition[])[],
): { subagents: SubagentDefinition[]; warnings: string[] } {
  const byName = new Map<string, SubagentDefinition>();
  const warnings: string[] = [];
  for (const definition of sources.flat()) {
    const first = byName.get(definition.name);
    if (first) {
      warnings.push(
        `${definition.source}: skipped: subagent "${definition.name}" is already defined in ${first.source}`,
      );
      continue;
    }
    byName.set(definition.name, definition);
  }
  const subagents = [...byName.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  return { subagents, warnings };
}
