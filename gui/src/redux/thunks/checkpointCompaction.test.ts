import {
  contentText,
  type ContextSnapshot,
  MIN_SUMMARY_OUTPUT_CAP,
} from "@nextcli/context";
import { ChatHistoryItem, ChatMessage } from "core";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { IIdeMessenger } from "../../context/IdeMessenger";
import { ChatHistoryItemWithMessageId } from "../slices/sessionSlice";
import type { AppThunkDispatch } from "../store";
import {
  checkpointBeforeRequest,
  checkpointPreparationResult,
  type CheckpointTurn,
  countCheckpointCall,
  recordCheckpointAnchor,
  resetCheckpointSessions,
  startCheckpointPreparation,
  withPrunedMarker,
} from "./checkpointCompaction";

vi.mock("./session", () => ({
  saveCurrentSession: vi.fn(() => ({ type: "session/save" })),
}));

const item = (
  id: string,
  role: "user" | "assistant",
  content: string,
): ChatHistoryItemWithMessageId =>
  ({
    message: { id, role, content },
    contextItems: [],
  }) as ChatHistoryItemWithMessageId;

const words = (word: string, n: number) => ` ${word}`.repeat(n);

// A window of 80,000 with 2,000 kept for the answer: threshold 63,000,
// prepareAt 50,400, waitAt 70,500; a fold must free 12,600. Just large enough
// to prepare summaries beside the turn's requests
const snapshot = (used: number, window: number): ContextSnapshot => ({
  window,
  threshold: {
    tokens: window - 2_000,
    action: "pruning",
    steps: [],
    outputReserve: 2_000,
  },
  segments: [],
  used,
  largestToolResults: [],
});

const history = [
  item("u1", "user", "Fix the TASK_MARKER bug"),
  item("a1", "assistant", words("reasoning", 52_500)),
  item("u2", "user", "the NEXT_ASK"),
  item("a2", "assistant", words("done", 1_750)),
  item("u3", "user", "go on"),
];

/** A response just streamed: its tool call still runs */
const running = {
  message: {
    id: "r1",
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id: "t1",
        type: "function",
        function: { name: "read_file", arguments: "{}" },
      },
    ],
  },
  contextItems: [],
  toolCallStates: [
    {
      toolCallId: "t1",
      status: "generated",
      toolCall: {
        id: "t1",
        type: "function",
        function: { name: "read_file", arguments: "{}" },
      },
      parsedArgs: {},
    },
  ],
} as unknown as ChatHistoryItemWithMessageId;

const readTool = {
  type: "function",
  function: { name: "read_file", parameters: { type: "object" } },
};

function turnOf(
  items = history,
  used = 52_500,
  window = 80_000,
): CheckpointTurn {
  return {
    sessionId: "s1",
    history: items,
    systemMessage: "System prompt",
    build: (from: ChatHistoryItem[]) =>
      from.map(
        (i) =>
          ({
            role: i.message.role,
            content: contentText(i.message.content),
          }) as ChatMessage,
      ),
    completionOptions: { tools: [readTool] as never },
    modelTitle: "model",
    snapshot: snapshot(used, window),
  };
}

/** The provider counted `promptTokens` for this turn's request */
function measured(turn: CheckpointTurn, promptTokens: number) {
  recordCheckpointAnchor(turn, { usage: { promptTokens } } as never, false);
}

function fakeMessenger(summary = "## Goal\nFix it. GUI_SUMMARY") {
  const request = vi.fn<(type: string, data?: unknown) => Promise<unknown>>(
    async (type: string) =>
      type === "conversation/compact"
        ? { status: "success", content: { summary, shortenedOutputs: 0 } }
        : { status: "success", content: undefined },
  );
  return { messenger: { request } as unknown as IIdeMessenger, request };
}

const compactCalls = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([type]) => type === "conversation/compact");

const dispatch = vi.fn(async () => ({
  payload: undefined,
})) as never as AppThunkDispatch;
const stored = () =>
  vi
    .mocked(dispatch)
    .mock.calls.map(([action]) => action as { type: string; payload?: any })
    .filter((a) => a.type === "session/setConversationSummary")
    .map((a) => a.payload);

const signal = () => new AbortController().signal;

describe("checkpoint compaction in the GUI", () => {
  afterEach(() => {
    resetCheckpointSessions();
    vi.mocked(dispatch).mockClear();
  });

  it("does nothing under the threshold", async () => {
    const { messenger, request } = fakeMessenger();
    measured(turnOf(), 39_400);

    const changed = await checkpointBeforeRequest(
      messenger,
      dispatch,
      turnOf(),
      signal(),
    );

    expect(changed).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("fits a summary by the highest ratio the conversation measured, not the last one", async () => {
    const { messenger, request } = fakeMessenger();
    // 74,400 for 52,500, then a request the provider counted as estimated
    measured(turnOf(), 74_400);
    measured(turnOf(history, 74_400), 74_400);

    await checkpointBeforeRequest(
      messenger,
      dispatch,
      turnOf(history, 74_400),
      signal(),
    );

    const [[, data]] = compactCalls(request) as [[string, any]];
    expect(data.checkpoint.anchorRatio).toBeCloseTo(74_400 / 52_500);
  });

  it("summarizes the older messages with the turn's prefix, and stores the checkpoint on the last of them", async () => {
    const { messenger, request } = fakeMessenger();
    measured(turnOf(), 74_400);

    const changed = await checkpointBeforeRequest(
      messenger,
      dispatch,
      turnOf(),
      signal(),
    );

    expect(changed).toBe(true);
    const [[, data]] = compactCalls(request) as [[string, any]];
    // The system prompt, the folded messages, then the instruction
    expect(data.messages[0]).toEqual({
      role: "system",
      content: "System prompt",
    });
    expect(String(data.messages[1].content)).toContain("TASK_MARKER");
    expect(String(data.messages.at(-1).content)).toContain(
      "Write a checkpoint",
    );
    // The turn's tools, and the summary's output cap: its budget, a tenth of
    // the threshold, and a quarter
    expect(data.checkpoint.options.tools).toEqual([readTool]);
    expect(data.checkpoint.options.maxTokens).toBe(7_875);
    // Core fits it as the provider counts: 74,400 measured for 52,500
    expect(data.checkpoint.anchorRatio).toBeCloseTo(74_400 / 52_500);
    // On the last folded message, with the facts and the recall tools named
    const [{ messageId, summary }] = stored();
    expect(messageId).toBe(data.messageId);
    expect(summary).toContain("[Checkpoint]");
    expect(summary).toContain("GUI_SUMMARY");
    expect(summary).toContain("Fix the TASK_MARKER bug");
  });

  it("copies the user's later messages into the checkpoint, verbatim", async () => {
    const { messenger } = fakeMessenger();
    const items = [
      history[0],
      history[1],
      item("um", "user", "also the MIDDLE_ASK"),
      item("am", "assistant", words("reasoning", 8_700)),
      ...history.slice(2),
    ];
    measured(turnOf(items), 74_400);

    await checkpointBeforeRequest(messenger, dispatch, turnOf(items), signal());

    const [{ summary }] = stored();
    expect(summary).toContain(
      'The user\'s later messages (oldest first, verbatim or cut to their first line): ["also the MIDDLE_ASK"]',
    );
  });

  it("commits a summary prepared while tools ran, with no request of its own", async () => {
    const { messenger, request } = fakeMessenger();
    countCheckpointCall("s1", true);
    measured(turnOf(), 52_500);
    startCheckpointPreparation(messenger, turnOf());
    expect(compactCalls(request)).toHaveLength(1);
    await checkpointPreparationResult("s1");

    const grown = [...history, item("a3", "assistant", "NEW_STEP")];
    measured(turnOf(grown), 65_600);
    const changed = await checkpointBeforeRequest(
      messenger,
      dispatch,
      turnOf(grown),
      signal(),
    );

    expect(changed).toBe(true);
    expect(compactCalls(request)).toHaveLength(1);
    expect(stored()).toHaveLength(1);
  });

  it("summarizes now when what it prepared was edited since", async () => {
    const { messenger, request } = fakeMessenger();
    measured(turnOf(), 52_500);
    startCheckpointPreparation(messenger, turnOf());

    const edited = [
      history[0],
      item("a1", "assistant", `${words("reasoning", 52_500)} edited`),
      ...history.slice(2),
    ];
    measured(turnOf(edited), 74_400);
    await checkpointBeforeRequest(
      messenger,
      dispatch,
      turnOf(edited),
      signal(),
    );

    expect(compactCalls(request)).toHaveLength(2);
  });

  it("starts again in the background when what it prepared was edited since and the request still fits", async () => {
    const { messenger, request } = fakeMessenger();
    measured(turnOf(), 52_500);
    startCheckpointPreparation(messenger, turnOf());
    await checkpointPreparationResult("s1");

    const edited = [
      history[0],
      item("a1", "assistant", `${words("reasoning", 52_500)} edited`),
      ...history.slice(2),
    ];
    measured(turnOf(edited), 65_600);

    expect(
      await checkpointBeforeRequest(
        messenger,
        dispatch,
        turnOf(edited),
        signal(),
      ),
    ).toBe(false);
    // Not committed, nor summarized now: prepared again from the edit
    expect(stored()).toHaveLength(0);
    expect(compactCalls(request)).toHaveLength(2);
  });

  it("below the threshold, starts no summary before the request: the one after the response can fold what the model reads now", async () => {
    const { messenger, request } = fakeMessenger();
    measured(turnOf(), 56_900);

    expect(
      await checkpointBeforeRequest(messenger, dispatch, turnOf(), signal()),
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("sends the request without waiting for a summary still running while it fits under waitAt", async () => {
    const { messenger, request } = fakeMessenger();
    // A summary still running
    request.mockImplementation(async (type: string) =>
      type === "conversation/compact"
        ? new Promise(() => {})
        : { status: "success", content: undefined },
    );
    measured(turnOf(), 52_500);
    startCheckpointPreparation(messenger, turnOf());
    measured(turnOf(), 65_600);

    expect(
      await checkpointBeforeRequest(messenger, dispatch, turnOf(), signal()),
    ).toBe(false);
    expect(compactCalls(request)).toHaveLength(1);
    expect(request).not.toHaveBeenCalledWith(
      "conversation/compact/abort",
      expect.anything(),
    );
    expect(checkpointPreparationResult("s1")).toBeDefined();
  });

  it("past the threshold, under waitAt, starts a summary and sends the request as it is, then commits it", async () => {
    const { messenger, request } = fakeMessenger();
    measured(turnOf(), 65_600);

    expect(
      await checkpointBeforeRequest(messenger, dispatch, turnOf(), signal()),
    ).toBe(false);
    expect(compactCalls(request)).toHaveLength(1);
    expect(stored()).toHaveLength(0);
    await checkpointPreparationResult("s1");

    const grown = [...history, item("a3", "assistant", "NEW_STEP")];
    measured(turnOf(grown), 65_600);
    expect(
      await checkpointBeforeRequest(
        messenger,
        dispatch,
        turnOf(grown),
        signal(),
      ),
    ).toBe(true);
    expect(compactCalls(request)).toHaveLength(1);
    expect(stored()).toHaveLength(1);
  });

  it("makes no summary that can't free enough, and summarizes in the same turn once a newer message makes the large one foldable", async () => {
    const { messenger, request } = fakeMessenger();
    // The newest message is all a fold could free
    const large = history.slice(0, 2);
    measured(turnOf(large), 74_400);

    expect(
      await checkpointBeforeRequest(
        messenger,
        dispatch,
        turnOf(large),
        signal(),
      ),
    ).toBe(false);
    expect(compactCalls(request)).toHaveLength(0);

    // No user turn in between: the next message is enough
    const grown = [...large, item("u2", "user", "go on")];
    expect(
      await checkpointBeforeRequest(
        messenger,
        dispatch,
        turnOf(grown),
        signal(),
      ),
    ).toBe(true);
    expect(String(compactCalls(request)[0][1])).toBeDefined();
    expect(stored()[0].messageId).toBe("a1");
  });

  it("prepares from the session's history with the response, folding what the request carried before it", async () => {
    const { messenger, request } = fakeMessenger();
    const sent = history.slice(0, 2);
    measured(turnOf(sent), 52_500);

    // From the request alone, its newest message is all a fold could free
    startCheckpointPreparation(messenger, turnOf(sent));
    expect(compactCalls(request)).toHaveLength(0);

    startCheckpointPreparation(messenger, turnOf([...sent, running]));
    const [[, data]] = compactCalls(request) as [[string, any]];
    expect(data.messageId).toBe("a1");
    expect(JSON.stringify(data.messages)).toContain("reasoning");
  });

  it("on a window too small for a head start, prepares only after a final answer, and summarizes now once a request reaches waitAt", async () => {
    const { messenger, request } = fakeMessenger();
    // threshold 14,400, waitAt 16,200
    const small = (items: ChatHistoryItemWithMessageId[]) =>
      turnOf(items, 12_000, 20_000);
    const sent = [
      item("u1", "user", "Fix the TASK_MARKER bug"),
      item("a1", "assistant", words("reasoning", 12_000)),
      item("u2", "user", "the NEXT_ASK"),
    ];

    // Past the threshold: neither before the request nor while its tools run
    measured(small(sent), 15_000);
    expect(
      await checkpointBeforeRequest(messenger, dispatch, small(sent), signal()),
    ).toBe(false);
    startCheckpointPreparation(messenger, small([...sent, running]));
    expect(compactCalls(request)).toHaveLength(0);

    startCheckpointPreparation(
      messenger,
      small([...sent, item("a2", "assistant", "The final answer")]),
    );
    expect(compactCalls(request)).toHaveLength(1);

    resetCheckpointSessions();
    measured(small(sent), 17_000);
    expect(
      await checkpointBeforeRequest(messenger, dispatch, small(sent), signal()),
    ).toBe(true);
    const [, [, data]] = compactCalls(request) as [unknown, [string, any]];
    expect(data.messageId).toBe("a1");
    // 1,440 and a quarter is below the floor
    expect(data.checkpoint.options.maxTokens).toBe(MIN_SUMMARY_OUTPUT_CAP);
  });

  it("stops waiting on Stop and drops the preparation", async () => {
    const { messenger, request } = fakeMessenger();
    // A summary that never comes back
    request.mockImplementation(async (type: string) =>
      type === "conversation/compact"
        ? new Promise(() => {})
        : { status: "success", content: undefined },
    );
    measured(turnOf(), 52_500);
    startCheckpointPreparation(messenger, turnOf());
    measured(turnOf(), 74_400);
    const stop = new AbortController();

    const waiting = checkpointBeforeRequest(
      messenger,
      dispatch,
      turnOf(),
      stop.signal,
    );
    stop.abort();

    expect(await waiting).toBe(false);
    expect(request).toHaveBeenCalledWith(
      "conversation/compact/abort",
      expect.objectContaining({ sessionId: "s1" }),
    );
    expect(stored()).toHaveLength(0);
  });

  it("does nothing once Stop came first, and keeps what it prepared", async () => {
    const { messenger, request } = fakeMessenger();
    // A summary still running
    request.mockImplementation(async (type: string) =>
      type === "conversation/compact"
        ? new Promise(() => {})
        : { status: "success", content: undefined },
    );
    measured(turnOf(), 52_500);
    startCheckpointPreparation(messenger, turnOf());
    measured(turnOf(), 65_600);
    // Stop while the request was being built
    const stop = new AbortController();
    stop.abort();

    expect(
      await checkpointBeforeRequest(messenger, dispatch, turnOf(), stop.signal),
    ).toBe(false);
    expect(compactCalls(request)).toHaveLength(1);
    expect(request).not.toHaveBeenCalledWith(
      "conversation/compact/abort",
      expect.anything(),
    );
    expect(stored()).toHaveLength(0);
  });

  it("stops a summary made now on Stop, stores nothing and doesn't pause", async () => {
    const { messenger, request } = fakeMessenger();
    let abort = () => {};
    request.mockImplementation(async (type: string) => {
      if (type === "conversation/compact") {
        // Core answers an aborted compaction with an error
        return new Promise((resolve) => {
          abort = () => resolve({ status: "error", error: "aborted" });
        });
      }
      if (type === "conversation/compact/abort") {
        abort();
      }
      return { status: "success", content: undefined };
    });
    measured(turnOf(), 74_400);
    const stop = new AbortController();

    const waiting = checkpointBeforeRequest(
      messenger,
      dispatch,
      turnOf(),
      stop.signal,
    );
    stop.abort();

    expect(await waiting).toBe(false);
    expect(stored()).toHaveLength(0);
    // The next request summarizes: a stopped summary didn't fail
    request.mockImplementation(fakeMessenger().request);
    expect(
      await checkpointBeforeRequest(messenger, dispatch, turnOf(), signal()),
    ).toBe(true);
  });

  it("pauses after a failed summary instead of asking again on the next request", async () => {
    const { messenger, request } = fakeMessenger("");
    request.mockImplementation(async () => ({
      status: "error",
      error: "The model returned an empty summary",
    }));
    measured(turnOf(), 74_400);

    expect(
      await checkpointBeforeRequest(messenger, dispatch, turnOf(), signal()),
    ).toBe(false);
    countCheckpointCall("s1", false);
    expect(
      await checkpointBeforeRequest(messenger, dispatch, turnOf(), signal()),
    ).toBe(false);
    expect(compactCalls(request)).toHaveLength(1);
  });

  it("waits out the pause when the summary it waited for failed", async () => {
    const { messenger, request } = fakeMessenger();
    request.mockImplementation(async () => ({
      status: "error",
      error: "The model returned an empty summary",
    }));
    measured(turnOf(), 52_500);
    startCheckpointPreparation(messenger, turnOf());
    measured(turnOf(), 74_400);

    expect(
      await checkpointBeforeRequest(messenger, dispatch, turnOf(), signal()),
    ).toBe(false);
    // No summary of its own after the failed one
    expect(compactCalls(request)).toHaveLength(1);
  });

  it("anchors only a request that was sent whole", async () => {
    const { messenger, request } = fakeMessenger();
    recordCheckpointAnchor(
      turnOf(),
      { usage: { promptTokens: 65_600 } } as never,
      true,
    );

    await checkpointBeforeRequest(messenger, dispatch, turnOf(), signal());

    // The estimate (52,500) alone is under the threshold
    expect(request).not.toHaveBeenCalled();
  });

  it("marks a pruned request after its system message", () => {
    const marked = withPrunedMarker([
      { role: "system", content: "S" },
      { role: "user", content: "U" },
    ]);
    expect(marked.map((m) => m.role)).toEqual(["system", "user", "user"]);
    expect(String(marked[1].content)).toContain("left out");
  });
});
