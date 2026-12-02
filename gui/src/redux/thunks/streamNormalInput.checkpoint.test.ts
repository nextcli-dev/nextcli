import { JSONContent } from "@tiptap/core";
import { ChatMessage, PromptLog } from "core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { RootState } from "../store";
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

// A window of 20,000 with 2,000 for the answer: threshold 14,400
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

/** One turn through the real thunks, with an earlier conversation over the threshold */
async function runTurn(compaction?: "checkpoint") {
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
  let sizes = [15_000, 5_000];
  store.mockIdeMessenger.responseHandlers["llm/compileChat"] = vi.fn(
    async ({ messages }: { messages: ChatMessage[] }) => {
      compiled.push(messages);
      const used = sizes[0];
      sizes = sizes.slice(1).length ? sizes.slice(1) : sizes;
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
  store.mockIdeMessenger.llmStreamChat = vi.fn(async function* () {
    yield [{ role: "assistant", content: "Done." }];
    return log;
  }) as never;

  await store.dispatch(
    streamResponseThunk({
      editorState,
      modifiers: { useCodebase: false, noContext: true },
    }) as never,
  );
  return { store, compiled, compact };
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
});
