import {
  anchoredTokens,
  anchorRatio,
  checkpointInstruction,
  checkpointMessage,
  collectFacts,
  compactionPolicy,
  type CompactionPolicy,
  contentText,
  type ContextSnapshot,
  decide,
  DecisionKind,
  DecisionReason,
  type EngineState,
  foldableTokens,
  hashText,
  initialEngineState,
  isPreparedValid,
  type JournalSourceItem,
  makeAnchor,
  onCall,
  onCompacted,
  onFailed,
  onUserTurn,
  planCut,
  Preparation,
  prepareCheckpoint,
  type PreparedCheckpoint,
  readFacts,
  summaryBudget,
  summaryOutputCap,
  tailBudget,
  type UsageAnchor,
  verbatimBudget,
} from "@nextcli/context";
import { unwrapResult } from "@reduxjs/toolkit";
import {
  ChatHistoryItem,
  ChatMessage,
  LLMFullCompletionOptions,
  PromptLog,
} from "core";
import { chatMessageIsEmpty } from "core/llm/messages";
import { BuiltInToolNames } from "core/tools/builtIn";

import type { IIdeMessenger } from "../../context/IdeMessenger";
import {
  ChatHistoryItemWithMessageId,
  setConversationSummary,
} from "../slices/sessionSlice";
import type { AppThunkDispatch, RootState } from "../store";
import { saveCurrentSession } from "./session";

// Checkpoint compaction in the GUI, behind the `compaction` setting: the
// engine of @nextcli/context, as cn uses it. A checkpoint is a summary of
// the older messages, stored on the last of them; constructMessages then
// sends it as a leading user message, and the messages after it verbatim.

const EDIT_TOOLS: Record<string, string[]> = {
  [BuiltInToolNames.EditExistingFile]: ["filepath"],
  [BuiltInToolNames.SingleFindAndReplace]: ["filepath"],
  [BuiltInToolNames.MultiEdit]: ["filepath"],
  [BuiltInToolNames.CreateNewFile]: ["filepath"],
};

const RECALL_TOOLS = {
  search: BuiltInToolNames.SearchHistory,
  read: BuiltInToolNames.ReadHistory,
};

// The GUI has no tokenizer: a message's size is its characters over this,
// scaled by how much the estimate under-counted at the anchor. The cut only
// needs to be close; the request after it is fit by core.
const CHARS_PER_TOKEN = 4;

/** The request of one turn, as streamNormalInput builds and compiles it */
export interface CheckpointTurn {
  sessionId: string;
  history: ChatHistoryItemWithMessageId[];
  /** The turn's system prompt, rules included */
  systemMessage: string;
  /** constructMessages over these items, with the turn's arguments */
  build: (items: ChatHistoryItem[]) => ChatMessage[];
  completionOptions: LLMFullCompletionOptions;
  modelTitle: string;
  /** What core measured of the compiled request */
  snapshot: ContextSnapshot;
}

interface Preparing {
  prepared: PreparedCheckpoint;
  messageId: string;
  /** The checkpoint text, or undefined when the request failed or stopped */
  result: Promise<string | undefined>;
  ready: boolean;
}

interface SessionCheckpoint {
  anchor?: UsageAnchor;
  engine: EngineState;
  preparation?: Preparing;
}

// Per session: the anchor, the engine's limits and a preparation. Not in
// redux: a preparation holds a request in flight.
const sessions = new Map<string, SessionCheckpoint>();

function session(sessionId: string): SessionCheckpoint {
  let state = sessions.get(sessionId);
  if (!state) {
    state = { engine: initialEngineState() };
    sessions.set(sessionId, state);
  }
  return state;
}

export function isCheckpointMode(state: RootState): boolean {
  return state.config.config.experimental?.compaction === "checkpoint";
}

function policyOf(snapshot: ContextSnapshot): CompactionPolicy {
  return compactionPolicy({
    window: snapshot.window,
    outputReserve: snapshot.threshold.outputReserve ?? 0,
  });
}

function prefixKeyOf(turn: CheckpointTurn): string {
  return hashText(
    JSON.stringify([
      turn.modelTitle,
      turn.systemMessage,
      turn.completionOptions.tools ?? [],
    ]),
  );
}

function tokensOf(state: SessionCheckpoint, turn: CheckpointTurn): number {
  return anchoredTokens(state.anchor, {
    estimate: turn.snapshot.used,
    prefixKey: prefixKeyOf(turn),
    history: turn.history,
  }).tokens;
}

/** Each request of a turn: a user's message starts the engine's turn */
export function countCheckpointCall(sessionId: string, newTurn: boolean) {
  const state = session(sessionId);
  state.engine = onCall(newTurn ? onUserTurn(state.engine) : state.engine);
}

/**
 * The items a request sent. The empty assistant message its answer streams
 * into isn't sent (constructMessages skips it) and is filled afterwards, so
 * keying it would never match the next request's history.
 */
function sentHistory(
  history: ChatHistoryItemWithMessageId[],
): ChatHistoryItemWithMessageId[] {
  const last = history.at(-1);
  return last?.message.role === "assistant" && chatMessageIsEmpty(last.message)
    ? history.slice(0, -1)
    : history;
}

/**
 * After a response: the provider's count of the request it answered, with
 * the highest ratio the conversation measured under the same prefix
 */
export function recordCheckpointAnchor(
  turn: CheckpointTurn,
  promptLog: PromptLog | undefined,
  didPrune: boolean,
) {
  const promptTokens = promptLog?.usage?.promptTokens ?? 0;
  if (didPrune || promptTokens <= 0 || turn.snapshot.used <= 0) {
    return;
  }
  const state = session(turn.sessionId);
  state.anchor = makeAnchor({
    promptTokens,
    estimate: turn.snapshot.used,
    prefixKey: prefixKeyOf(turn),
    history: sentHistory(turn.history),
    previous: state.anchor,
  });
}

function sizeOf(item: ChatHistoryItem): number {
  const outputs = (item.toolCallStates ?? []).flatMap((s) =>
    (s.output ?? []).map((o) => o.content),
  );
  const context = item.contextItems.map((c) => c.content);
  return [contentText(item.message.content), ...outputs, ...context].reduce(
    (sum, text) => sum + text.length,
    0,
  );
}

/** The summary request for a cut: the turn's prefix, then the instruction */
function summaryRequest(
  turn: CheckpointTurn,
  start: number,
  cut: number,
): {
  messages: ChatMessage[];
  options: LLMFullCompletionOptions;
  /** Core fits the request to the window as the provider counts it */
  anchorRatio: number;
} {
  const policy = policyOf(turn.snapshot);
  const budgetTokens = summaryBudget(policy);
  const folded = turn
    .build(turn.history.slice(0, cut))
    .filter((m) => m.role !== "system");
  return {
    messages: [
      { role: "system", content: turn.systemMessage },
      ...folded,
      {
        role: "user",
        content: checkpointInstruction({ budgetTokens, updating: start > 0 }),
      },
    ],
    options: {
      ...turn.completionOptions,
      // The summary's own cap: core adds the thinking budget the call keeps
      // and stays within the model's maxTokens, which only core knows
      maxTokens: summaryOutputCap(budgetTokens),
    },
    anchorRatio: anchorRatio(session(turn.sessionId).anchor),
  };
}

/**
 * Where the folded messages start and end (no end: nothing to fold), and
 * what folding them frees, sized as the trigger counts
 */
function planGuiCut(
  state: SessionCheckpoint,
  turn: CheckpointTurn,
): { start: number; cut?: number; foldable: number } {
  const previous = turn.history.findLastIndex((i) => !!i.conversationSummary);
  const start = previous + 1;
  const ratio = anchorRatio(state.anchor);
  const items = turn.history.slice(start);
  const count = (item: JournalSourceItem) =>
    Math.ceil((sizeOf(item as ChatHistoryItem) / CHARS_PER_TOKEN) * ratio);
  const relative = planCut(items, {
    tailTokens: tailBudget(policyOf(turn.snapshot)),
    count,
  });
  return {
    start,
    cut: relative === undefined ? undefined : start + relative,
    foldable: foldableTokens(items, relative, count),
  };
}

/** The checkpoint text of a summary of the messages from `start` to `cut` */
function checkpointText(
  turn: CheckpointTurn,
  start: number,
  cut: number,
  summary: string,
  options: LLMFullCompletionOptions,
): string {
  const previous = turn.history[start - 1]?.conversationSummary;
  const recall = (options.tools ?? []).some(
    (tool) => tool.function.name === RECALL_TOOLS.search,
  );
  return checkpointMessage({
    summary,
    facts: collectFacts(turn.history.slice(start, cut), {
      editTools: EDIT_TOOLS,
      previous: previous ? readFacts(previous) : undefined,
      verbatimBudgetTokens: verbatimBudget(policyOf(turn.snapshot)),
    }),
    folded: cut - start,
    recall,
    recallTools: RECALL_TOOLS,
  });
}

/** Asks core for the summary and makes the checkpoint text of it */
async function summarize(
  messenger: IIdeMessenger,
  turn: CheckpointTurn,
  start: number,
  cut: number,
): Promise<string> {
  const {
    messages,
    options,
    anchorRatio: ratio,
  } = summaryRequest(turn, start, cut);
  const result = await messenger.request("conversation/compact", {
    sessionId: turn.sessionId,
    messageId: turn.history[cut - 1].message.id,
    messages,
    checkpoint: { options, anchorRatio: ratio },
  });
  if (result.status === "error") {
    throw new Error(result.error);
  }
  return checkpointText(turn, start, cut, result.content.summary, options);
}

/**
 * "Compact now" on the message at `index`, in checkpoint mode: the summary
 * request of everything since the previous checkpoint up to that message,
 * as an automatic checkpoint sends it (the turn's system prompt, tools and
 * output cap), and the checkpoint text of its answer. A summary already on
 * that message is left out, so compacting again starts from the one before.
 */
export function manualCheckpointRequest(
  turn: CheckpointTurn,
  index: number,
): {
  messages: ChatMessage[];
  options: LLMFullCompletionOptions;
  anchorRatio: number;
  checkpointText: (summary: string) => string;
} {
  const history = turn.history.map((item, i) =>
    i === index ? { ...item, conversationSummary: undefined } : item,
  );
  const at = { ...turn, history };
  const start =
    history.slice(0, index).findLastIndex((i) => !!i.conversationSummary) + 1;
  const cut = index + 1;
  const request = summaryRequest(at, start, cut);
  const { options } = request;
  return {
    ...request,
    checkpointText: (summary) =>
      checkpointText(at, start, cut, summary, options),
  };
}

/**
 * After a response past prepareAt: the summary is asked for while its tools
 * run, from the start of the request just sent, so the provider reads it
 * from its cache. The turn's history is the session's, with the response:
 * its tool calls still run, so it is kept, and what the request carried
 * before it can be folded. Also from the check before a request, past the
 * threshold while the request still fits. A window too small for a head
 * start prepares only after a final answer, or once the request is past
 * `waitAt`.
 */
export function startCheckpointPreparation(
  messenger: IIdeMessenger,
  turn: CheckpointTurn,
): void {
  const state = session(turn.sessionId);
  if (state.preparation) {
    return;
  }
  const plan = planGuiCut(state, turn);
  const last = turn.history.at(-1);
  const { kind } = decide(state.engine, {
    tokens: tokensOf(state, turn),
    foldable: plan.foldable,
    policy: policyOf(turn.snapshot),
    preparation: Preparation.None,
    canPrepare: true,
    // A final answer: no request waits for the summary
    idle: last?.message.role === "assistant" && !last.toolCallStates?.length,
  });
  if (
    (kind !== DecisionKind.Prepare && kind !== DecisionKind.Compact) ||
    plan.cut === undefined
  ) {
    return;
  }
  const cut = plan.cut;
  const preparing: Preparing = {
    prepared: prepareCheckpoint(turn.history, cut, prefixKeyOf(turn)),
    messageId: turn.history[cut - 1].message.id,
    ready: false,
    result: Promise.resolve(undefined),
  };
  preparing.result = summarize(messenger, turn, plan.start, cut).then(
    (text) => {
      preparing.ready = true;
      return text;
    },
    () => {
      if (state.preparation === preparing) {
        state.preparation = undefined;
        state.engine = onFailed(state.engine);
      }
      return undefined;
    },
  );
  state.preparation = preparing;
}

/** Stops a session's preparation: Stop, a session switch or delete */
export function dropCheckpointPreparation(
  messenger: IIdeMessenger,
  sessionId: string,
): void {
  const state = sessions.get(sessionId);
  const preparing = state?.preparation;
  if (!state || !preparing) {
    return;
  }
  state.preparation = undefined;
  if (!preparing.ready) {
    void messenger.request("conversation/compact/abort", {
      sessionId,
      messageId: preparing.messageId,
    });
  }
}

async function store(
  dispatch: AppThunkDispatch,
  messageId: string,
  text: string,
): Promise<void> {
  dispatch(setConversationSummary({ messageId, summary: text }));
  unwrapResult(
    await dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: false }),
    ),
  );
}

/** The promise's value, or "stopped" once the signal aborts */
async function unlessStopped<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | "stopped"> {
  let stop = () => {};
  const stopped = new Promise<"stopped">((resolve) => {
    stop = () => resolve("stopped");
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([promise, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/**
 * Before a request: past the threshold, commits a prepared checkpoint that
 * is ready. While the request still fits under `waitAt` it goes out as it
 * is: one still running isn't waited for, and one is started if none runs,
 * unless the window is too small for a head start.
 * From `waitAt` on, it waits for the one running or summarizes now. Whether
 * the history changed, so the caller builds the request again. A failure
 * leaves the conversation as it is, for the request's own fit; so does
 * Stop, at any point.
 */
export async function checkpointBeforeRequest(
  messenger: IIdeMessenger,
  dispatch: AppThunkDispatch,
  turn: CheckpointTurn,
  /**
   * Stop: stops waiting for a preparation, and drops it, or stops the
   * summary made now
   */
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) {
    return false;
  }
  const state = session(turn.sessionId);
  const policy = policyOf(turn.snapshot);
  // One made for a history that changed since is of no use
  if (
    state.preparation &&
    !isPreparedValid(
      state.preparation.prepared,
      turn.history,
      prefixKeyOf(turn),
    )
  ) {
    dropCheckpointPreparation(messenger, turn.sessionId);
  }
  const status = !state.preparation
    ? Preparation.None
    : state.preparation.ready
      ? Preparation.Ready
      : Preparation.Running;
  const plan = planGuiCut(state, turn);
  const { kind, reason } = decide(state.engine, {
    tokens: tokensOf(state, turn),
    foldable: plan.foldable,
    policy,
    preparation: status,
    canPrepare: true,
  });
  if (kind === DecisionKind.Prepare) {
    // Past the threshold: started now rather than summarizing now. Below it,
    // one starts after the response, which can fold what the model reads now
    if (reason === DecisionReason.Over) {
      startCheckpointPreparation(messenger, turn);
    }
    return false;
  }
  if (kind === DecisionKind.CommitPrepared && state.preparation) {
    const preparing = state.preparation;
    const settled = await unlessStopped(preparing.result, signal);
    if (settled === "stopped") {
      dropCheckpointPreparation(messenger, turn.sessionId);
      return false;
    }
    const text = settled;
    // Failed: the engine pauses, as after a failed compaction
    if (text === undefined) {
      return false;
    }
    const valid =
      state.preparation === preparing &&
      isPreparedValid(preparing.prepared, turn.history, prefixKeyOf(turn));
    state.preparation = undefined;
    if (valid) {
      await store(dispatch, preparing.messageId, text);
      return true;
    }
  } else if (kind !== DecisionKind.Compact) {
    return false;
  }
  // Nothing prepared, or it went stale: summarize now
  if (plan.cut === undefined) {
    return false;
  }
  const cut = plan.cut;
  const messageId = turn.history[cut - 1].message.id;
  const stop = () =>
    void messenger.request("conversation/compact/abort", {
      sessionId: turn.sessionId,
      messageId,
    });
  signal.addEventListener("abort", stop, { once: true });
  try {
    const text = await summarize(messenger, turn, plan.start, cut);
    if (signal.aborted) {
      return false;
    }
    await store(dispatch, messageId, text);
    return true;
  } catch {
    // Stopped: not a failure, so no pause
    if (!signal.aborted) {
      state.engine = onFailed(state.engine);
    }
    return false;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** After a compaction: the pause after a failure is over */
export function checkpointCompacted(sessionId: string) {
  const state = session(sessionId);
  state.engine = onCompacted(state.engine);
}

const PRUNED_MARKER =
  "[Earlier messages were left out of this request to fit the context window.]";

/** A pruned request, with a note to the model after its system message */
export function withPrunedMarker(messages: ChatMessage[]): ChatMessage[] {
  const at = messages[0]?.role === "system" ? 1 : 0;
  return [
    ...messages.slice(0, at),
    { role: "user", content: PRUNED_MARKER },
    ...messages.slice(at),
  ];
}

/** Tests only */
export function resetCheckpointSessions(): void {
  sessions.clear();
}

/** Tests only: the summary a session's preparation will give */
export function checkpointPreparationResult(
  sessionId: string,
): Promise<string | undefined> | undefined {
  return sessions.get(sessionId)?.preparation?.result;
}
