import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import type { ModelConfig } from "@nextcli/config-yaml";
import {
  anchorRatio,
  type CheckpointFacts,
  checkpointInstruction,
  checkpointMessage,
  collectFacts,
  contentText,
  foldableTokens,
  isCheckpoint,
  type JournalSourceItem,
  omitToolOutputs,
  planCut,
  readFacts,
  summaryBudget,
  summaryOutputCap,
  tailBudget,
  verbatimBudget,
} from "@nextcli/context";
import { isSubagentReports, isSubagentsStillRunning } from "@nextcli/subagent";
import type { ChatCompletionTool } from "openai/resources/chat/completions.mjs";

import { isWrapUpMessage } from "../stream/agentLoopLimits.js";
import { thinkingBudgetOf } from "../stream/streamChatResponse.types.js";
import {
  COMPACTION_NEXT_PROMPT,
  EMPTY_ANSWER_PROMPT,
} from "../stream/turnContinuation.js";
import { writeChecklistTool } from "../tools/writeChecklist.js";
import { logger } from "../util/logger.js";
import {
  countChatHistoryTokens,
  historySentToModel,
} from "../util/tokenizer.js";

import { type CheckpointState, policyFor } from "./state.js";

/** The edit tools and the arguments that name the file they change */
const EDIT_TOOLS: Record<string, string[]> = {
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  Write: ["filepath"],
};

const RECALL_TOOLS = ["SearchHistory", "ReadHistory"];

/** The checklist whose open items a checkpoint carries */
const CHECKLIST_TOOL = { name: writeChecklistTool.name, argument: "checklist" };

/** User messages cn writes itself, which the facts never count as the user's */
function isHostMessage(text: string): boolean {
  return (
    text === COMPACTION_NEXT_PROMPT ||
    text === EMPTY_ANSWER_PROMPT ||
    isWrapUpMessage(text) ||
    isSubagentReports(text) ||
    isSubagentsStillRunning(text)
  );
}

// When the provider rejects the summary request as too long: the newest tool
// outputs kept, and what replaces the others
const OVERFLOW_KEEP_OUTPUTS = 2;
const OMITTED_OUTPUT =
  "[output left out of this summary request to fit the context window]";

/** What a checkpoint compaction summarizes and keeps */
export interface CheckpointPlan {
  /** The messages the summary replaces */
  folded: ChatHistoryItem[];
  /** The newest messages, kept verbatim after the checkpoint */
  tail: ChatHistoryItem[];
  facts: CheckpointFacts;
  /** Tokens the summary should stay within */
  budgetTokens: number;
  /** Whether the next request offers the recall tools */
  recall: boolean;
}

/**
 * The facts of the folded messages, carried on from the checkpoint they
 * start with; the kept tail is read for a newer checklist only
 */
function factsOf(
  folded: ChatHistoryItem[],
  tail: ChatHistoryItem[],
  model: ModelConfig,
): CheckpointFacts {
  const previous = isCheckpoint(folded[0])
    ? readFacts(contentText(folded[0].message.content))
    : undefined;
  return collectFacts(folded, {
    editTools: EDIT_TOOLS,
    previous,
    checklistTool: CHECKLIST_TOOL,
    tail,
    verbatimBudgetTokens: verbatimBudget(policyFor(model)),
    isHostMessage,
  });
}

/**
 * A plan prepared earlier, at its commit: everything after its cut is the
 * tail now, and the facts take a checklist written since from it
 */
export function planAtCommit(
  plan: CheckpointPlan,
  chatHistory: ChatHistoryItem[],
  model: ModelConfig,
): CheckpointPlan {
  const tail = historySentToModel(chatHistory).slice(plan.folded.length);
  return { ...plan, tail, facts: factsOf(plan.folded, tail, model) };
}

/** The continue prompt a legacy compaction appended: never a tail's start */
function isContinuePrompt(item: ChatHistoryItem): boolean {
  return (
    item.message.role === "user" &&
    contentText(item.message.content) === COMPACTION_NEXT_PROMPT
  );
}

/**
 * The messages a request sends after the history that count for a cut: the
 * user's, not the prompts cn writes itself (legacy's continue prompt among
 * them). The model answered everything before a user's new message, so the
 * step before it can be folded.
 */
export function userFollowers(
  followedBy: ChatHistoryItem[] | undefined,
): ChatHistoryItem[] {
  return (followedBy ?? []).filter(
    (item) =>
      item.message.role === "user" &&
      !isHostMessage(contentText(item.message.content)),
  );
}

interface CutInput {
  chatHistory: ChatHistoryItem[];
  model: ModelConfig;
  state: CheckpointState;
  /** The user's messages the request sends after the history (`userFollowers`) */
  followers?: ChatHistoryItem[];
}

/**
 * Where a checkpoint made now would cut the history, counted in the
 * provider's tokens. Planned on what the request sends: a user's message
 * after the history is its newest item, so the history's last step can be
 * folded too.
 */
function cutOf(input: CutInput) {
  const { model, state } = input;
  const sent = historySentToModel(input.chatHistory);
  const items = [...sent, ...(input.followers ?? [])];
  // Sized in the provider's tokens, as the trigger counts them
  const ratio = anchorRatio(state.anchor);
  const count = (item: JournalSourceItem) =>
    Math.ceil(countChatHistoryTokens([item as ChatHistoryItem], model) * ratio);
  const cut = planCut(items, {
    tailTokens: tailBudget(policyFor(model)),
    count,
    canCutAt: (index) => !isContinuePrompt(items[index]),
  });
  return {
    sent,
    cut: cut === undefined ? undefined : Math.min(cut, sent.length),
    count,
  };
}

/**
 * What a checkpoint made now would free, in the provider's tokens: what its
 * cut folds. With no cut, a compaction summarizes everything, as legacy;
 * that counts only when the provider refused the request, never as a reason
 * to fold a step the model hasn't read yet.
 */
export function foldableNow(input: CutInput, forced = false): number {
  const { sent, cut, count } = cutOf(input);
  return foldableTokens(sent, cut ?? (forced ? sent.length : undefined), count);
}

/**
 * Where the checkpoint goes: the older messages to summarize and the newest
 * to keep, about 20% of the threshold, never splitting a tool call from its
 * result or a step still running. Undefined when there is nothing older to
 * summarize; the caller then summarizes the whole conversation.
 */
export function planCheckpoint(
  input: CutInput & { tools: ChatCompletionTool[] },
): CheckpointPlan | undefined {
  const { model, tools } = input;
  const { sent, cut } = cutOf(input);
  const policy = policyFor(model);
  if (cut === undefined) {
    return undefined;
  }
  const folded = sent.slice(0, cut);
  const tail = sent.slice(cut);
  return {
    folded,
    tail,
    facts: factsOf(folded, tail, model),
    budgetTokens: summaryBudget(policy),
    recall: tools.some((tool) => RECALL_TOOLS.includes(tool.function.name)),
  };
}

/** The instruction appended to the folded messages for the summary call */
export function checkpointPrompt(plan: CheckpointPlan): ChatHistoryItem {
  return {
    message: {
      role: "user",
      content: checkpointInstruction({
        budgetTokens: plan.budgetTokens,
        updating: isCheckpoint(plan.folded[0]),
      }),
    },
    contextItems: [],
  };
}

/**
 * The summary call's max_tokens: the budget with a quarter on top, at least
 * the cap's floor, and the turn's thinking budget on top, so the call keeps
 * it. No cap of its own for a summary of everything (legacy, or checkpoint
 * mode with nothing older to fold).
 */
export function checkpointOutputCap(
  plan: CheckpointPlan | undefined,
  model: ModelConfig,
): number {
  if (!plan) {
    return Infinity;
  }
  return summaryOutputCap(plan.budgetTokens, thinkingBudgetOf(model));
}

/**
 * The checkpoint item: a user message, so it may open any provider's
 * conversation, with the exact facts and the summary. It carries the
 * summary as `conversationSummary`, like a legacy summary.
 */
export function checkpointItem(
  plan: CheckpointPlan,
  summary: string,
): ChatHistoryItem {
  return {
    message: {
      role: "user",
      content: checkpointMessage({
        summary,
        facts: plan.facts,
        // An earlier checkpoint is replaced, not counted as a message
        folded: plan.folded.filter((item) => !isCheckpoint(item)).length,
        recall: plan.recall,
      }),
    },
    contextItems: [],
    conversationSummary: summary,
  };
}

/**
 * The summary request's messages with the older tool outputs left out, all
 * but the newest two, for when the provider found it too long. Undefined
 * when there is nothing to leave out.
 */
export function leaveOutOlderOutputs(
  history: ChatHistoryItem[],
): { history: ChatHistoryItem[]; omitted: number } | undefined {
  const shrunk = omitToolOutputs(history, {
    keepNewest: OVERFLOW_KEEP_OUTPUTS,
    pointer: () => OMITTED_OUTPUT,
  });
  // omitToolOutputs copies only what it changes
  const omitted = history.reduce((n, item, i) => {
    if (item === shrunk[i]) {
      return n;
    }
    if (item.message.role === "tool") {
      return n + 1;
    }
    const states = item.toolCallStates ?? [];
    return (
      n + states.filter((s, j) => s !== shrunk[i].toolCallStates?.[j]).length
    );
  }, 0);
  if (omitted === 0) {
    return undefined;
  }
  logger.warn(
    `The provider found the summary request too long: ${omitted} older tool outputs left out of it`,
  );
  return { history: shrunk, omitted };
}
