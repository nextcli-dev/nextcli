import { contentText, type JournalSourceItem } from "../items.js";
import { isCheckpoint } from "./checkpoint.js";

export const MAX_TASK_CHARS = 2_000;
export const MAX_ERROR_CHARS = 1_000;
export const MAX_EDITED_FILES = 50;
export const MAX_OPEN_ITEMS = 30;
export const MAX_ITEM_CHARS = 300;
/** A user message that doesn't fit whole keeps this much of its first line */
export const USER_LINE_CHARS = 200;
/** Ends a user message cut to its first line */
export const TRUNCATED = "… [truncated]";
/** How the facts turn a token budget into characters, as the GUI plans */
const CHARS_PER_TOKEN = 4;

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
  /** The unchecked items of the latest checklist; unset when none is open */
  openItems?: string[];
  /**
   * The user's later messages, the oldest first: whole, or the older ones
   * cut to their first line to fit the budget. Unset when there are none.
   */
  userMessages?: string[];
  /** How many older user messages didn't fit at all */
  omittedUserMessages?: number;
}

export interface FactOptions {
  /** Edit tool names, each with the argument names that hold a path */
  editTools?: Record<string, string[]>;
  /** The facts of the checkpoint these items start with, if any */
  previous?: CheckpointFacts;
  /** The host's checklist tool and the argument holding its markdown */
  checklistTool?: { name: string; argument: string };
  /** Tokens the user's later messages may take; none are kept without it */
  userBudgetTokens?: number;
  /** User-role messages the host wrote itself, never the person's words */
  isHostMessage?: (text: string) => boolean;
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

/** The unchecked `- [ ]` items of a checklist's markdown */
function openItems(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .map((line) => /^\s*[-*]\s+\[ \]\s+(.+)$/.exec(line)?.[1]?.trim())
    .filter((item): item is string => !!item)
    .slice(0, MAX_OPEN_ITEMS)
    .map((item) => cap(item, MAX_ITEM_CHARS));
}

/**
 * The messages that fit `budgetChars`, the newest first: each whole, or cut
 * to its first line, until not even that fits. Returned oldest first, with
 * how many older ones were left out.
 */
function fitMessages(
  messages: string[],
  budgetChars: number,
): { kept: string[]; omitted: number } {
  const kept: string[] = [];
  let room = budgetChars;
  let i = messages.length - 1;
  for (; i >= 0; i--) {
    const text = messages[i];
    const first = text.split(/\r?\n/)[0];
    const line = `${first.slice(0, USER_LINE_CHARS)}${TRUNCATED}`;
    const fitted = text.length <= room ? text : line;
    if (fitted.length > room) {
      break;
    }
    kept.unshift(fitted);
    room -= fitted.length;
  }
  return { kept, omitted: i + 1 };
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
 * again, its error stands until a later call of the same tool succeeds, its
 * checklist until a newer one, and its user messages come before the new
 * ones. Deterministic: the same items give the same facts.
 */
export function collectFacts(
  items: JournalSourceItem[],
  options: FactOptions = {},
): CheckpointFacts {
  const { editTools = {}, previous, checklistTool, isHostMessage } = options;
  let task = previous?.task;
  let checklist = previous?.openItems ?? [];
  const later = [...(previous?.userMessages ?? [])];
  // Insertion order is edit order: a file edited again is deleted and added
  const files = new Set(previous?.editedFiles);
  let lastError = previous?.lastError;
  let errorTool = lastError === undefined ? undefined : previous?.lastErrorTool;

  for (const item of items) {
    if (isCheckpoint(item)) {
      continue;
    }
    if (item.message.role === "user") {
      const text = contentText(item.message.content).trim();
      if (!text || isHostMessage?.(text)) {
        // Nothing the person wrote
      } else if (task === undefined) {
        task = cap(text, MAX_TASK_CHARS);
      } else {
        later.push(text);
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
      const succeeded = run.status === undefined || run.status === "done";
      if (checklistTool && run.name === checklistTool.name && succeeded) {
        const markdown = parseArgs(run.args)[checklistTool.argument];
        if (typeof markdown === "string") {
          // The latest checklist replaces the earlier ones
          checklist = openItems(markdown);
        }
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
  // Without a budget the host keeps no user messages: the facts carry over
  const fitted =
    options.userBudgetTokens === undefined
      ? { kept: previous?.userMessages ?? [], omitted: 0 }
      : fitMessages(later, options.userBudgetTokens * CHARS_PER_TOKEN);
  const omitted = (previous?.omittedUserMessages ?? 0) + fitted.omitted;
  return {
    task,
    // The newest files when there are too many: those are the ones in play
    editedFiles: [...files].slice(-MAX_EDITED_FILES),
    lastError,
    lastErrorTool: lastError === undefined ? undefined : errorTool,
    openItems: checklist.length ? checklist : undefined,
    userMessages: fitted.kept.length ? fitted.kept : undefined,
    omittedUserMessages: omitted || undefined,
  };
}

/** The heading above the facts in a checkpoint; they end at a blank line */
export const FACTS_HEADING = "## Exact facts (copied, not summarized)";

const TASK_LABEL = "Task (the first message, verbatim):";
const FILES_LABEL = "Files edited:";
const ERROR_LABEL = "Last unresolved error:";
const ERROR_TOOL_LABEL = "Failed tool:";
const ITEMS_LABEL = "Open checklist items:";
const MESSAGES_LABEL = "The user's later messages (verbatim, oldest first):";
const OMITTED_LABEL = "Older user messages left out:";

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
  if (facts.openItems?.length) {
    lines.push(`${ITEMS_LABEL} ${JSON.stringify(facts.openItems)}`);
  }
  if (facts.omittedUserMessages) {
    lines.push(`${OMITTED_LABEL} ${JSON.stringify(facts.omittedUserMessages)}`);
  }
  if (facts.userMessages?.length) {
    lines.push(`${MESSAGES_LABEL} ${JSON.stringify(facts.userMessages)}`);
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
  const strings = (value: unknown) => {
    const list = Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string")
      : [];
    return list.length ? list : undefined;
  };
  const omitted = factLine(lines, OMITTED_LABEL);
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
    openItems: strings(factLine(lines, ITEMS_LABEL)),
    userMessages: strings(factLine(lines, MESSAGES_LABEL)),
    omittedUserMessages:
      typeof omitted === "number" && Number.isInteger(omitted) && omitted > 0
        ? omitted
        : undefined,
  };
}
