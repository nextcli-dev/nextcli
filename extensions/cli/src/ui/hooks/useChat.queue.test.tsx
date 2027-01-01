import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { Text } from "ink";
import { render } from "ink-testing-library";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { services } from "../../services/index.js";
import { messageQueue } from "../../stream/messageQueue.js";

import { useChat } from "./useChat.js";

// The real hook, queue and history service; the model's turns are scripted
const { streamChatResponse } = vi.hoisted(() => ({
  streamChatResponse: vi.fn(),
}));
vi.mock("../../stream/streamChatResponse.js", () => ({
  streamChatResponse,
  requestTools: async () => [],
}));

// Room for slow CI runners
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

let chat: ReturnType<typeof useChat>;
function Chat() {
  chat = useChat({
    model: { name: "test", provider: "openai", model: "gpt-4" },
    llmApi: {} as never,
    initialPrompt: "First",
    onShowConfigSelector: () => {},
    onShowMCPSelector: () => {},
    onShowUpdateSelector: () => {},
  });
  return <Text>chat</Text>;
}

describe("a message queued during a turn", () => {
  beforeEach(() => {
    vi.spyOn(services.systemMessage, "getSystemMessage").mockResolvedValue(
      "SYSTEM",
    );
  });

  it("keeps that turn in the conversation", async () => {
    const turn = Promise.withResolvers<void>();
    const sent: unknown[][] = [];
    streamChatResponse.mockImplementation(
      async (history: ChatHistoryItem[]) => {
        sent.push(history.map((item) => item.message.content));
        await turn.promise;
        services.chatHistory.addAssistantMessage(`Answer ${sent.length}`);
      },
    );
    render(<Chat />);
    await until(() => expect(sent).toEqual([["First"]]));

    await messageQueue.enqueueMessage("Second");
    turn.resolve();

    const conversation = ["First", "Answer 1", "Second"];
    await until(() => expect(sent[1]).toEqual(conversation));
    await until(() =>
      expect(
        services.chatHistory.getHistory().map((item) => item.message.content),
      ).toEqual([...conversation, "Answer 2"]),
    );
  });

  it("goes on after Escape, also when Enter asks to resume that turn", async () => {
    const turn = Promise.withResolvers<void>();
    const sent: unknown[] = [];
    streamChatResponse.mockImplementation(
      async (history: ChatHistoryItem[]) => {
        sent.push(history.at(-1)!.message.content);
        await turn.promise;
      },
    );
    render(<Chat />);
    await until(() => expect(sent).toEqual(["First"]));
    await messageQueue.enqueueMessage("Second");

    await until(() => expect(chat.isWaitingForResponse).toBe(true));
    chat.handleInterrupt();
    await until(() => expect(chat.isWaitingForResponse).toBe(false));
    await chat.handleUserMessage("");
    expect(sent).toEqual(["First"]);

    turn.resolve();
    await until(() => expect(sent).toEqual(["First", "Second"]));
  });
});
