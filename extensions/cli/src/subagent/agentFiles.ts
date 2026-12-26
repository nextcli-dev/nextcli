import * as fs from "fs";
import * as path from "path";

import { parseMarkdownRule } from "@nextcli/config-yaml";
import { parseSubagentFile, type SubagentDefinition } from "@nextcli/subagent";

import { safeStderr } from "../init.js";
import { isHeadlessMode } from "../util/cli.js";
import { logger } from "../util/logger.js";

/**
 * Each agent file's content when it was last parsed, and its definition. The
 * tools are built for every request: a file is parsed again only when it
 * changes, so its warnings show once per change.
 */
const parsedFiles = new Map<
  string,
  { content: string; definition?: SubagentDefinition }
>();
const shownWarnings = new Set<string>();

/**
 * In cn.log, and once per process in the terminal: above the TUI, or on
 * stderr with cn -p, whose console init.ts silences
 */
export function warnOnce(message: string): void {
  if (shownWarnings.has(message)) {
    return;
  }
  shownWarnings.add(message);
  logger.warn(message);
  if (isHeadlessMode()) {
    safeStderr(`Warning: ${message}\n`);
  } else {
    console.warn(`Warning: ${message}`);
  }
}

function parseAgentFile(
  filePath: string,
  content: string,
): SubagentDefinition | undefined {
  const { frontmatter, markdown } = parseMarkdownRule(content);
  // YAML that isn't a mapping (a bare string) has no keys to read
  const keys =
    frontmatter &&
    typeof frontmatter === "object" &&
    !Array.isArray(frontmatter)
      ? (frontmatter as Record<string, unknown>)
      : {};
  const { definition, warnings, notes } = parseSubagentFile({
    path: filePath,
    frontmatter: keys,
    body: markdown,
  });
  warnings.forEach(warnOnce);
  for (const note of notes) {
    logger.debug(note);
  }
  return definition;
}

/** The subagents defined in a folder's `*.md` files, in file-name order */
export function readAgentFiles(dir: string): SubagentDefinition[] {
  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((file) => file.toLowerCase().endsWith(".md"))
      .sort();
  } catch {
    return [];
  }

  const definitions: SubagentDefinition[] = [];
  for (const file of files) {
    const filePath = path.join(dir, file);
    let content: string;
    try {
      if (!fs.statSync(filePath).isFile()) {
        continue;
      }
      content = fs.readFileSync(filePath, "utf-8");
    } catch (error) {
      warnOnce(`${filePath}: skipped: ${(error as Error).message}`);
      continue;
    }
    let parsed = parsedFiles.get(filePath);
    if (parsed?.content !== content) {
      parsed = { content, definition: parseAgentFile(filePath, content) };
      parsedFiles.set(filePath, parsed);
    }
    if (parsed.definition) {
      definitions.push(parsed.definition);
    }
  }
  return definitions;
}
