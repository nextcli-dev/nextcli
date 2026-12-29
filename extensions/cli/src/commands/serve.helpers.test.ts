import { describe, expect, it, vi } from "vitest";

import type { StreamCallbacks } from "../stream/streamChatResponse.types.js";

const { streamChatResponse, addSystemMessage } = vi.hoisted(() => ({
  streamChatResponse: vi.fn(),
  addSystemMessage: vi.fn(),
}));

vi.mock("../stream/streamChatResponse.js", () => ({ streamChatResponse }));
vi.mock("../services/index.js", () => ({
  services: { chatHistory: { addSystemMessage } },
}));

const { streamChatResponseWithInterruption } = await import(
  "./serve.helpers.js"
);

describe("cn serve's permission requests", () => {
  // GET /state shows the client which call waits for an answer
  it("names the subagent that asks", async () => {
    const state = {
      session: { history: [] },
      pendingPermissions: [],
    } as unknown as Parameters<typeof streamChatResponseWithInterruption>[0];
    streamChatResponse.mockImplementationOnce(
      async (...args: unknown[]): Promise<string> => {
        const callbacks = args[4] as StreamCallbacks;
        callbacks.onToolPermissionRequest?.(
          "Write",
          { filepath: "notes.txt" },
          "tool-request-1",
          undefined,
          { name: "reader", toolCallId: "call_1" },
        );
        return "";
      },
    );

    await streamChatResponseWithInterruption(
      state,
      {},
      new AbortController(),
      () => false,
    );

    expect(state.pendingPermissions).toMatchObject([
      {
        toolName: "Write",
        requestId: "tool-request-1",
        subagent: { name: "reader", toolCallId: "call_1" },
      },
    ]);
    expect(addSystemMessage).toHaveBeenCalledWith(
      "WARNING: Tool Write of subagent reader requires permission",
    );
  });
});
