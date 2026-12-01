import { contentText, type JournalSourceItem } from "../items.js";
import { isCheckpoint } from "./checkpoint.js";

export const MAX_TASK_CHARS = 2_000;
export const MAX_ERROR_CHARS = 1_000;
export const MAX_EDITED_FILES = 50;

/**
 * Facts a summary may not paraphrase. They are copied into the checkpoint
 * as they are, and carried from one checkpoint to the next.
 */
export interface CheckpointFacts {
  /** The first user message */
  task?: string;
  /** Files the edit tools wrote, the least recently edited first */
  editedFiles: string[];
  /** The output of the last failed tool call, if nothing fixed it after */
  lastError?: string;
  /** The tool that call was to, so a later checkpoint can still clear it */
  lastErrorTool?: string;
}

export interface FactOptions {
  /** Edit tool names, each with the argument names that hold a path */
  editTools?: Record<string, string[]>;
  /** The facts of the checkpoint these items start with, if any */
  previous?: CheckpointFacts;
}

const cap = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

function parseArgs(args: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(args ?? "");
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

interface ToolRun {
  name?: string;
  args?: string;
  status?: string;
  /** Joined only for a failed call: the others' outputs are never read */
  output?: { content?: string }[];
}

const outputText = (run: ToolRun) =>
  (run.output ?? []).map((o) => o.content ?? "").join("\n");

function toolRuns(item: JournalSourceItem): ToolRun[] {
  const states = item.toolCallStates ?? [];
  if (states.length) {
    return states.map((s) => ({
      name: s.toolCall?.function?.name,
      args: s.toolCall?.function?.arguments,
      status: s.status,
      output: s.output,
    }));
  }
  return (item.message.toolCalls ?? []).map((c) => ({
    name: c.function?.name,
    args: c.function?.arguments,
  }));
}

/**
 * The facts of a history, merged with the previous checkpoint's: its task
 * wins (the first message is inside it), its files come first unless edited
 * again, and its error stands until a later call of the same tool succeeds.
 * Deterministic: the same items give the same facts.
 */
export function collectFacts(
  items: JournalSourceItem[],
  options: FactOptions = {},
): CheckpointFacts {
  const { editTools = {}, previous } = options;
  let task = previous?.task;
  // Insertion order is edit order: a file edited again is deleted and added
  const files = new Set(previous?.editedFiles);
  let lastError = previous?.lastError;
  let errorTool = lastError === undefined ? undefined : previous?.lastErrorTool;

  for (const item of items) {
    if (isCheckpoint(item)) {
      continue;
    }
    if (task === undefined && item.message.role === "user") {
      const text = contentText(item.message.content).trim();
      if (text) {
        task = cap(text, MAX_TASK_CHARS);
      }
    }
    for (const run of toolRuns(item)) {
      if (run.status === "errored") {
        lastError = cap(
          outputText(run).trim() || "(no output)",
          MAX_ERROR_CHARS,
        );
        errorTool = run.name;
        continue;
      }
      if (
        run.status === "done" &&
        lastError !== undefined &&
        errorTool !== undefined &&
        run.name === errorTool
      ) {
        lastError = undefined;
        errorTool = undefined;
      }
      const keys =
        run.name && Object.hasOwn(editTools, run.name)
          ? editTools[run.name]
          : undefined;
      if (!keys || (run.status !== undefined && run.status !== "done")) {
        continue;
      }
      const args = parseArgs(run.args);
      for (const key of keys) {
        const value = args[key];
        if (typeof value === "string" && value) {
          // An edited file moves to the end, so the newest stay when capped
          files.delete(value);
          files.add(value);
        }
      }
    }
  }
  return {
    task,
    // The newest files when there are too many: those are the ones in play
    editedFiles: [...files].slice(-MAX_EDITED_FILES),
    lastError,
    lastErrorTool: lastError === undefined ? undefined : errorTool,
  };
}

/** The heading above the facts in a checkpoint; they end at a blank line */
export const FACTS_HEADING = "## Exact facts (copied, not summarized)";

const TASK_LABEL = "Task (the first message, verbatim):";
const FILES_LABEL = "Files edited:";
const ERROR_LABEL = "Last unresolved error:";
const ERROR_TOOL_LABEL = "Failed tool:";

/**
 * The facts as text the model reads and `readFacts` parses back. Each is
 * one line with a JSON value, so no text inside a fact can end it early.
 */
export function renderFacts(facts: CheckpointFacts): string {
  const lines: string[] = [];
  if (facts.task !== undefined) {
    lines.push(`${TASK_LABEL} ${JSON.stringify(facts.task)}`);
  }
  lines.push(`${FILES_LABEL} ${JSON.stringify(facts.editedFiles)}`);
  if (facts.lastError !== undefined) {
    lines.push(`${ERROR_LABEL} ${JSON.stringify(facts.lastError)}`);
    if (facts.lastErrorTool !== undefined) {
      lines.push(`${ERROR_TOOL_LABEL} ${JSON.stringify(facts.lastErrorTool)}`);
    }
  }
  return lines.join("\n");
}

/** The lines under the facts heading, up to the blank line after them */
function factLines(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.indexOf(FACTS_HEADING);
  if (start === -1) {
    return [];
  }
  const end = lines.indexOf("", start + 1);
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

function factLine(lines: string[], label: string): unknown {
  const line = lines.find((l) => l.startsWith(`${label} `));
  if (line === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(line.slice(label.length + 1));
  } catch {
    return undefined;
  }
}

/**
 * The facts in a checkpoint's text, so a resumed session carries them into
 * its next checkpoint. Only the facts block is read, never the summary
 * after it, which the model wrote. Empty facts when the text has none.
 */
export function readFacts(text: string): CheckpointFacts {
  const lines = factLines(text);
  const task = factLine(lines, TASK_LABEL);
  const files = factLine(lines, FILES_LABEL);
  const error = factLine(lines, ERROR_LABEL);
  const errorTool = factLine(lines, ERROR_TOOL_LABEL);
  const lastError = typeof error === "string" ? error : undefined;
  return {
    task: typeof task === "string" ? task : undefined,
    editedFiles: Array.isArray(files)
      ? files.filter((f): f is string => typeof f === "string")
      : [],
    lastError,
    lastErrorTool:
      lastError !== undefined && typeof errorTool === "string"
        ? errorTool
        : undefined,
  };
}
