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
  /**
   * The unchecked items of the latest checklist, the first ones when they
   * don't all fit; unset when none is open
   */
  openItems?: string[];
  /** How many of its open items didn't fit */
  omittedOpenItems?: number;
  /**
   * The user's later messages, the oldest first: each whole when it fits,
   * else cut to its first line to fit the budget, the newest too. Unset
   * when there are none.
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
  /**
   * The messages kept after the cut. Read only for a newer checklist: the
   * request carries everything else in them as it is.
   */
  tail?: JournalSourceItem[];
  /**
   * Tokens the open checklist items and the user's later messages may take
   * together: the items up to half, the messages the rest. Without it no
   * new user messages are collected (the previous checkpoint's carry over)
   * and the items keep only their own caps.
   */
  verbatimBudgetTokens?: number;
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

/**
 * A checklist line: a `-`, `*`, `+` or numbered item with a box, `[ ]` or
 * `[]` open and `[x]` done; the text after it
 */
const CHECKLIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s*\[( ?|x|X)\]\s*(.*)$/;

/**
 * The open items of a checklist's markdown. Undefined when no line has a
 * box: a list in a form this doesn't read, which mustn't clear the items
 * carried so far.
 */
function checklistItems(markdown: string): string[] | undefined {
  const lines = markdown
    .split(/\r?\n/)
    .map((line) => CHECKLIST_LINE.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  if (lines.length === 0) {
    return undefined;
  }
  return lines
    .filter(([, box]) => box.trim() === "")
    .map(([, , item]) => item.trim())
    .filter(Boolean)
    .map((item) => cap(item, MAX_ITEM_CHARS));
}

/**
 * The open items that fit `budgetChars`, in list order: the next ones to do
 * come first. Undefined budget: only the count cap.
 */
function fitItems(
  items: string[],
  budgetChars: number | undefined,
): { kept: string[]; omitted: number } {
  const kept: string[] = [];
  let room = budgetChars ?? Infinity;
  for (const item of items.slice(0, MAX_OPEN_ITEMS)) {
    if (item.length > room) {
      break;
    }
    kept.push(item);
    room -= item.length;
  }
  return { kept, omitted: items.length - kept.length };
}

/**
 * The messages that fit `budgetChars`, the newest first: each whole, or cut
 * to its first line when it doesn't fit whole (the newest too), until not
 * even that fits. Returned oldest first, with how many older ones were left
 * out.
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

/** The open items a successful checklist call wrote, if it can be read */
function checklistOf(
  run: ToolRun,
  checklistTool: FactOptions["checklistTool"],
): string[] | undefined {
  const succeeded = run.status === undefined || run.status === "done";
  if (!checklistTool || run.name !== checklistTool.name || !succeeded) {
    return undefined;
  }
  const markdown = parseArgs(run.args)[checklistTool.argument];
  return typeof markdown === "string" ? checklistItems(markdown) : undefined;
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
 * checklist until a newer one (in the kept tail too), and its user messages
 * come before the new ones. Deterministic: the same items give the same
 * facts.
 */
export function collectFacts(
  items: JournalSourceItem[],
  options: FactOptions = {},
): CheckpointFacts {
  const { editTools = {}, previous, checklistTool, isHostMessage } = options;
  let task = previous?.task;
  let checklist = previous?.openItems ?? [];
  let checklistOmitted = previous?.omittedOpenItems ?? 0;
  const newChecklist = (run: ToolRun) => {
    const found = checklistOf(run, checklistTool);
    if (found !== undefined) {
      // The latest checklist replaces the earlier ones
      checklist = found;
      checklistOmitted = 0;
    }
  };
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
      // Only what the person wrote
      if (text && !isHostMessage?.(text)) {
        if (task === undefined) {
          task = cap(text, MAX_TASK_CHARS);
        } else {
          later.push(text);
        }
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
      newChecklist(run);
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
  // A checklist the kept messages updated: the facts must not contradict it
  for (const item of options.tail ?? []) {
    toolRuns(item).forEach(newChecklist);
  }
  const budget =
    options.verbatimBudgetTokens === undefined
      ? undefined
      : options.verbatimBudgetTokens * CHARS_PER_TOKEN;
  const open = fitItems(
    checklist,
    budget === undefined ? undefined : Math.floor(budget / 2),
  );
  const itemChars = open.kept.reduce((n, item) => n + item.length, 0);
  // Without a budget no new user messages are collected; the previous
  // checkpoint's carry over
  const fitted =
    budget === undefined
      ? { kept: previous?.userMessages ?? [], omitted: 0 }
      : fitMessages(later, budget - itemChars);
  const omitted = (previous?.omittedUserMessages ?? 0) + fitted.omitted;
  const itemsOmitted = checklistOmitted + open.omitted;
  return {
    task,
    // The newest files when there are too many: those are the ones in play
    editedFiles: [...files].slice(-MAX_EDITED_FILES),
    lastError,
    lastErrorTool: lastError === undefined ? undefined : errorTool,
    openItems: open.kept.length ? open.kept : undefined,
    omittedOpenItems: itemsOmitted || undefined,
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
const ITEMS_OMITTED_LABEL = "Open checklist items left out:";
const MESSAGES_LABEL =
  "The user's later messages (oldest first, verbatim or cut to their first line):";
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
  if (facts.omittedOpenItems) {
    lines.push(
      `${ITEMS_OMITTED_LABEL} ${JSON.stringify(facts.omittedOpenItems)}`,
    );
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
  const count = (value: unknown) =>
    typeof value === "number" && Number.isInteger(value) && value > 0
      ? value
      : undefined;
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
    omittedOpenItems: count(factLine(lines, ITEMS_OMITTED_LABEL)),
    userMessages: strings(factLine(lines, MESSAGES_LABEL)),
    omittedUserMessages: count(factLine(lines, OMITTED_LABEL)),
  };
}
