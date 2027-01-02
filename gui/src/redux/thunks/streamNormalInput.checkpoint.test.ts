import { JSONContent } from "@tiptap/core";
import { ChatMessage, PromptLog } from "core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { newSession } from "../slices/sessionSlice";
import { RootState } from "../store";
import { cancelStream } from "./cancelStream";
import { resetCheckpointSessions } from "./checkpointCompaction";
import { streamResponseThunk } from "./streamResponse";

vi.mock("../util/getBaseSystemMessage", () => ({
  getBaseSystemMessage: vi.fn(() => "You are a helpful assistant."),
}));

vi.mock(
  "../../components/mainInput/TipTapEditor/utils/resolveEditorContent",
  () => ({
    resolveEditorContent: vi.fn(async () => ({
      selectedContextItems: [],
      selectedCode: [],
      content: "Plan the cleanup",
      legacyCommandWithInput: undefined,
    })),
  }),
);

const editorState: JSONContent = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "text", text: "Plan the cleanup" }],
    },
  ],
};

const log: PromptLog = {
  prompt: "Plan the cleanup",
  completion: "Done.",
  modelProvider: "deepseek",
  modelTitle: "DeepSeek V4 Pro",
};

// A window of 20,000 with 2,000 for the answer: threshold 14,400, and past
// waitAt (16,200) a request waits for its checkpoint
const snapshot = (used: number) => ({
  window: 20_000,
  used,
  threshold: {
    tokens: 18_000,
    action: "pruning",
    steps: [],
    outputReserve: 2_000,
  },
  segments: [],
  largestToolResults: [],
});

/**
 * A session with an earlier conversation, driven through the real thunks.
 * Each compile of a request measures the next of `sizes` (the last one
 * repeats); each response reports `promptTokens` when given.
 */
function setup({
  compaction,
  sizes = [17_000, 5_000],
  promptTokens,
}: {
  compaction?: "checkpoint";
  sizes?: number[];
  promptTokens?: number;
} = {}) {
  const state = getEmptyRootState();
  state.config.config.selectedModelByRole.chat = {
    title: "DeepSeek V4 Pro",
    model: "deepseek-v4-pro",
    provider: "deepseek",
    underlyingProviderName: "deepseek",
  };
  state.config.config.experimental = { compaction };
  state.session.id = "s1";
  state.session.history = [
    {
      message: { id: "u1", role: "user", content: "Fix the TASK_MARKER bug" },
      contextItems: [],
    },
    {
      message: {
        id: "a1",
        role: "assistant",
        content: " reasoning".repeat(8_000),
      },
      contextItems: [],
    },
    {
      message: { id: "u2", role: "user", content: "the NEXT_ASK" },
      contextItems: [],
    },
    {
      message: { id: "a2", role: "assistant", content: "checked" },
      contextItems: [],
    },
  ];
  const store = createMockStore(state as RootState);
  const compiled: ChatMessage[][] = [];
  let queue = sizes;
  store.mockIdeMessenger.responseHandlers["llm/compileChat"] = vi.fn(
    async ({ messages }: { messages: ChatMessage[] }) => {
      compiled.push(messages);
      const used = queue[0];
      queue = queue.slice(1).length ? queue.slice(1) : queue;
      return {
        compiledChatMessages: messages,
        didPrune: false,
        contextPercentage: used / 20_000,
        snapshot: snapshot(used),
      };
    },
  ) as never;
  const compact = vi.fn(async () => ({
    summary: "## Goal\nFix it. GUI_SUMMARY",
    shortenedOutputs: 0,
  }));
  store.mockIdeMessenger.responseHandlers["conversation/compact"] =
    compact as never;
  store.mockIdeMessenger.responses["history/save"] = undefined;
  const streamChat = vi.fn(async function* () {
    yield [{ role: "assistant", content: "Done." }];
    return promptTokens
      ? { ...log, usage: { promptTokens, completionTokens: 10 } }
      : log;
  });
  store.mockIdeMessenger.llmStreamChat = streamChat as never;

  const send = () =>
    store.dispatch(
      streamResponseThunk({
        editorState,
        modifiers: { useCodebase: false, noContext: true },
      }) as never,
    );
  const session = () => (store.getState() as RootState).session;
  return { store, compiled, compact, streamChat, send, session };
}

/** One turn over the threshold */
async function runTurn(compaction?: "checkpoint") {
  const turn = setup({ compaction });
  await turn.send();
  return turn;
}

describe("a VS Code turn over the threshold", () => {
  afterEach(() => {
    resetCheckpointSessions();
  });

  it("checkpoints the older messages first, then sends the checkpoint ahead of the rest", async () => {
    const { store, compiled, compact } = await runTurn("checkpoint");

    expect(compact).toHaveBeenCalledTimes(1);
    // Built again after the checkpoint: the system prompt, the checkpoint as
    // a user message, then the newer messages as they were
    expect(compiled).toHaveLength(2);
    const [system, checkpoint, ...rest] = compiled[1];
    expect(system.role).toBe("system");
    expect(String(system.content)).not.toContain("GUI_SUMMARY");
    expect(checkpoint.role).toBe("user");
    expect(String(checkpoint.content)).toContain("[Checkpoint]");
    expect(JSON.stringify(rest)).toContain("Plan the cleanup");
    expect(JSON.stringify(compiled[1])).not.toContain('TASK_MARKER bug"');

    const history = (store.getState() as RootState).session.history;
    expect(history.filter((item) => item.conversationSummary).length).toBe(1);
  });

  it("leaves the conversation alone in legacy mode", async () => {
    const { compiled, compact } = await runTurn();

    expect(compact).not.toHaveBeenCalled();
    expect(compiled).toHaveLength(1);
  });

  it("counts the next message from the provider's count of the last request", async () => {
    // The first request measures 4,500 and the provider counts 10,000, over
    // twice as many (the most an estimate is scaled by), and under prepareAt
    // (10,080). The next one measures 7,700: 10,000 + 3,200 x 2 = 16,400 from
    // the anchor, past waitAt (16,200); 7,700 x 2 = 15,400 without it, which
    // goes out as it is.
    const turn = setup({
      compaction: "checkpoint",
      sizes: [4_500, 7_700, 4_000],
      promptTokens: 10_000,
    });
    // The answer streams into the empty assistant message the turn added
    await turn.send();
    expect(turn.compact).not.toHaveBeenCalled();

    await turn.send();

    expect(turn.compact).toHaveBeenCalledTimes(1);
    expect(turn.compiled).toHaveLength(3);
    expect(
      turn.session().history.filter((item) => item.conversationSummary),
    ).toHaveLength(1);
  });

  it.each([["checkpoint" as const], [undefined]])(
    "sends nothing when Stop comes while the request is built (compaction: %s)",
    async (compaction) => {
      const turn = setup({ compaction });
      const handlers = turn.store.mockIdeMessenger.responseHandlers;
      const compile = handlers["llm/compileChat"] as (
        data: unknown,
      ) => Promise<unknown>;
      handlers["llm/compileChat"] = vi.fn(async (data: unknown) => {
        void turn.store.dispatch(cancelStream() as never);
        return compile(data);
      }) as never;

      await turn.send();

      // Over the threshold, but a stopped turn makes no checkpoint
      expect(turn.compact).not.toHaveBeenCalled();
      expect(turn.streamChat).not.toHaveBeenCalled();
      expect(turn.session().isStreaming).toBe(false);
    },
  );

  it("sends nothing when Stop comes during a summary made now", async () => {
    const turn = setup({ compaction: "checkpoint" });
    const handlers = turn.store.mockIdeMessenger.responseHandlers;
    let abortSummary = () => {};
    // Stop while core summarizes; core fails an aborted summary
    handlers["conversation/compact"] = vi.fn(
      () =>
        new Promise((_, reject) => {
          abortSummary = () => reject(new Error("aborted"));
          void turn.store.dispatch(cancelStream() as never);
        }),
    ) as never;
    const abort = vi.fn(async () => abortSummary());
    handlers["conversation/compact/abort"] = abort as never;

    await turn.send();

    expect(abort).toHaveBeenCalledTimes(1);
    expect(turn.streamChat).not.toHaveBeenCalled();
    expect(turn.session().isStreaming).toBe(false);
    expect(
      turn.session().history.some((item) => item.conversationSummary),
    ).toBe(false);
  });

  it("leaves the next session alone when the session is left during a summary", async () => {
    const turn = setup({ compaction: "checkpoint" });
    const handlers = turn.store.mockIdeMessenger.responseHandlers;
    const other = [
      {
        message: { id: "o1", role: "user" as const, content: "OTHER_CHAT" },
        contextItems: [],
      },
    ];
    // The session is left while core summarizes, and the summary still comes
    // back: the abort reached core too late
    handlers["conversation/compact"] = vi.fn(async () => {
      turn.store.dispatch(
        newSession({
          sessionId: "s2",
          title: "Other",
          workspaceDirectory: "",
          history: other,
        }),
      );
      return { summary: "## Goal\nFix it. GUI_SUMMARY", shortenedOutputs: 0 };
    }) as never;
    handlers["conversation/compact/abort"] = vi.fn(async () => {}) as never;

    await turn.send();

    expect(turn.streamChat).not.toHaveBeenCalled();
    const { id, history, isStreaming } = turn.session();
    expect(id).toBe("s2");
    expect(isStreaming).toBe(false);
    expect(history).toHaveLength(1);
    expect(history[0].message.content).toBe("OTHER_CHAT");
    expect(history[0].conversationSummary).toBeUndefined();
  });
});
