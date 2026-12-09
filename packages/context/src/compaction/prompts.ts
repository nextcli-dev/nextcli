import { type CheckpointFacts, FACTS_HEADING, renderFacts } from "./facts.js";
import type { CompactionPolicy } from "./policy.js";

export const MIN_SUMMARY_BUDGET = 1_000;
export const MAX_SUMMARY_BUDGET = 8_000;
/** The share of the threshold a checkpoint summary may use */
export const SUMMARY_RATIO = 0.1;

export const MAX_VERBATIM_BUDGET = 8_000;
/**
 * The share of the threshold the open checklist items and the user's later
 * messages may take together in a checkpoint. Small: at 64K the system
 * prompt, tools, the kept tail and the summary already come close to the
 * line a compaction must end below.
 */
export const VERBATIM_RATIO = 0.03;

/**
 * Tokens the open checklist items and the user's later messages may take
 * together in a checkpoint's facts
 */
export function verbatimBudget(policy: CompactionPolicy): number {
  return Math.min(
    Math.round(VERBATIM_RATIO * policy.threshold),
    MAX_VERBATIM_BUDGET,
  );
}

/** Tokens a checkpoint summary should stay within */
export function summaryBudget(policy: CompactionPolicy): number {
  return Math.min(
    Math.max(Math.round(SUMMARY_RATIO * policy.threshold), MIN_SUMMARY_BUDGET),
    MAX_SUMMARY_BUDGET,
  );
}

/**
 * The summary call's `max_tokens` is never below this: whatever the budget,
 * Claude wrote 1.7–2.5K tokens for each summary of the eval's tasks, and one
 * cut at a small window's cap (2,078 at 48K) is asked for again, uncached
 */
export const MIN_SUMMARY_OUTPUT_CAP = 4_000;

/**
 * `max_tokens` for the summary call: the budget with a quarter on top (a
 * model asked for N tokens writes a little over), at least
 * `MIN_SUMMARY_OUTPUT_CAP`, plus the thinking the call keeps. Without a cap a
 * thinking model wrote 13–17K tokens for one summary.
 */
export function summaryOutputCap(budget: number, thinkingTokens = 0): number {
  return (
    Math.max(Math.ceil(budget * 1.25), MIN_SUMMARY_OUTPUT_CAP) +
    Math.max(0, thinkingTokens)
  );
}

/**
 * The instruction appended to the conversation's own request (same system
 * prompt and tools, so the provider reuses its cache). `updating` when the
 * conversation starts with an earlier checkpoint: the new one replaces it.
 */
export function checkpointInstruction(input: {
  budgetTokens: number;
  updating: boolean;
}): string {
  const { budgetTokens, updating } = input;
  return [
    "Stop working on the task for this one reply. Do not call any tools.",
    updating
      ? "The conversation starts with a checkpoint of earlier work. Write a new checkpoint that replaces it: keep what still matters from it, and add what happened since."
      : "Write a checkpoint of the conversation so far. It will replace the earlier messages, and you will continue the task from it and from the most recent messages, which are kept as they are.",
    `Stay under about ${budgetTokens} tokens. Use these sections, and leave out a section with nothing in it:`,
    "",
    "## Goal",
    "What the user asked for, with every requirement and constraint they stated, in their words where it matters.",
    "## Decisions",
    "Choices made and why, including approaches tried and rejected.",
    "## State",
    "Files changed or created and what changed in each; commands run and their results; what is done and what is verified.",
    "## Errors",
    "Errors met, their exact messages or codes, and how each was fixed or why it is still open.",
    "## Values",
    "Exact values the rest of the task needs: identifiers, paths, numbers, strings found in tool output. Copy them exactly.",
    "## Next",
    "The next concrete steps.",
    "",
    "Be specific and exact. Don't describe the conversation; record what it established.",
  ].join("\n");
}

/**
 * The text of the checkpoint item that replaces the summarized messages. It
 * says that messages were folded (so the model knows earlier turns are
 * gone) and, when the recall tools are offered, how to read them back.
 */
export function checkpointMessage(input: {
  summary: string;
  facts: CheckpointFacts;
  /** How many messages this checkpoint folded, this time */
  folded: number;
  /** Whether the recall tools are offered */
  recall: boolean;
  /** The recall tools' names in this host; cn's by default */
  recallTools?: { search: string; read: string };
}): string {
  const { summary, facts, folded, recall } = input;
  const tools = input.recallTools ?? {
    search: "SearchHistory",
    read: "ReadHistory",
  };
  const lead = `[Checkpoint] ${folded} earlier message${folded === 1 ? " was" : "s were"} folded into this summary to free the context window.`;
  const how = recall
    ? ` Their full text is kept: use ${tools.search} to find something in them and ${tools.read} to read them.`
    : " Their full text is no longer available to you.";
  return [
    lead + how,
    "",
    FACTS_HEADING,
    renderFacts(facts),
    "",
    summary.trim(),
  ].join("\n");
}
