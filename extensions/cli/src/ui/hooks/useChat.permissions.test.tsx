import fs from "fs";

import { render } from "ink-testing-library";
import React, { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toolPermissionManager } from "../../permissions/permissionManager.js";
import { PERMISSIONS_YAML_PATH } from "../../permissions/permissionsYamlLoader.js";
import type { ToolPermissions } from "../../permissions/types.js";
import { services } from "../../services/index.js";
import { executeStreamedToolCalls } from "../../stream/streamChatResponse.helpers.js";
import type { StreamCallbacks } from "../../stream/streamChatResponse.types.js";
import type { PreprocessedToolCall, Tool } from "../../tools/types.js";
import { ChatScreenContent } from "../components/ChatScreenContent.js";

import { useChat } from "./useChat.js";

// The real hook, prompt, permission manager and rules. Only the model's turn
// is scripted: its subagents run commands at the same time.
const { streamChatResponse } = vi.hoisted(() => ({
  streamChatResponse: vi.fn(),
}));
vi.mock("../../stream/streamChatResponse.js", () => ({
  streamChatResponse,
  requestTools: async () => [],
}));
vi.mock("../UserInput.js", async () => {
  const { Text } = await import("ink");
  return { UserInput: () => <Text>INPUT</Text> };
});

// Room for slow CI runners
const until = <T,>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: 10_000 });

const TAB = "\t";
const SHIFT_TAB = "\u001b[Z";
const DOWN = "\u001b[B";
const ESCAPE = "\u001b";

interface Ask {
  subagent: string;
  command: string;
  readonly?: boolean;
}

/** The commands that ran, in order */
let ran: string[];
/** Stops one subagent, by name */
let stop: Record<string, () => void>;
let app: ReturnType<typeof render> | undefined;
/** The request whose prompt listens for keys */
let listening: string | undefined;

const bash = {
  name: "Bash",
  run: async ({ command }: { command: string }) => {
    ran.push(command);
    return "done";
  },
} as unknown as Tool;

async function runSubagent(
  { subagent, command, readonly }: Ask,
  callbacks: StreamCallbacks,
  turn: AbortSignal,
) {
  const own = new AbortController();
  turn.addEventListener("abort", () => own.abort());
  stop[subagent] = () => own.abort();
  const call: PreprocessedToolCall = {
    id: subagent,
    name: "Bash",
    arguments: { command },
    argumentsStr: JSON.stringify({ command }),
    startNotified: false,
    tool: bash,
  };
  await executeStreamedToolCalls(
    [call],
    {
      onToolPermissionRequest: (name, args, requestId, preview) =>
        callbacks.onToolPermissionRequest!(name, args, requestId, preview, {
          name: subagent,
          toolCallId: subagent,
        }),
    },
    false,
    own.signal,
    async (): Promise<ToolPermissions> => ({
      ...services.toolPermissions.getPermissions(),
      readonly,
    }),
    () => {},
  );
}

function Chat() {
  const chat = useChat({
    model: { name: "test", provider: "openai", model: "gpt-4" },
    llmApi: {} as never,
    initialPrompt: "Go",
    onShowConfigSelector: () => {},
    onShowMCPSelector: () => {},
    onShowUpdateSelector: () => {},
  });
  // Runs after the prompt's own effects, which start listening
  const requestId = chat.activePermissionRequest?.requestId;
  useEffect(() => {
    listening = requestId;
  }, [requestId]);
  return (
    <ChatScreenContent
      {...chat}
      isInputDisabled={!!chat.activePermissionRequest}
      isRemoteMode={false}
    />
  );
}

/** Starts a turn whose subagents ask in this order, and waits for the first */
async function start(...asks: Ask[]) {
  streamChatResponse.mockImplementation(
    async (
      _history: unknown,
      _model: unknown,
      _llmApi: unknown,
      controller: AbortController,
      callbacks: StreamCallbacks,
    ) => {
      for (const [index, ask] of asks.entries()) {
        void runSubagent(ask, callbacks, controller.signal);
        await until(() =>
          expect(toolPermissionManager.getPendingRequestIds()).toHaveLength(
            index + 1,
          ),
        );
      }
      await until(() =>
        expect(toolPermissionManager.getPendingRequestIds()).toHaveLength(0),
      );
    },
  );
  app = render(<Chat />);
  await shows(asks[0].subagent, asks.length);
}

const frame = () => app!.lastFrame() ?? "";

/** The prompt shows this subagent's request, with this many waiting */
const shows = (subagent: string, waiting: number) =>
  until(() =>
    expect(frame()).toContain(
      waiting > 1
        ? `Subagent ${subagent} asks (1 of ${waiting}):`
        : `Subagent ${subagent} asks:`,
    ),
  );

async function press(key: string) {
  const [first] = toolPermissionManager.getPendingRequestIds();
  await until(() => expect(listening).toBe(first));
  app!.stdin.write(key);
}

beforeEach(async () => {
  ran = [];
  stop = {};
  listening = undefined;
  // "Don't ask again" saves a rule, which would answer the next test's requests
  fs.rmSync(PERMISSIONS_YAML_PATH, { force: true });
  await services.toolPermissions.initialize();
  vi.spyOn(services.systemMessage, "getSystemMessage").mockResolvedValue(
    "SYSTEM",
  );
});

afterEach(() => {
  for (const requestId of toolPermissionManager.getPendingRequestIds()) {
    toolPermissionManager.rejectRequest(requestId);
  }
  app?.unmount();
});

describe("calls that need approval at the same time", () => {
  it("are asked one after the other, in order", async () => {
    await start(
      { subagent: "first", command: "npm test" },
      { subagent: "second", command: "npm run build" },
    );
    expect(frame()).toContain("npm test");
    expect(frame()).not.toContain("npm run build");

    await press(TAB);
    await shows("second", 1);
    expect(frame()).toContain("npm run build");
    await until(() => expect(ran).toEqual(["npm test"]));

    await press(TAB);
    await until(() => expect(ran).toEqual(["npm test", "npm run build"]));
    await until(() => expect(frame()).toContain("INPUT"));
  });

  it("each start at the first choice", async () => {
    await start(
      { subagent: "first", command: "npm test" },
      { subagent: "second", command: "npm run build" },
    );
    await press(DOWN);
    await until(() =>
      expect(frame()).toContain("> Continue + don't ask again"),
    );
    await press("y");
    await shows("second", 1);
    expect(frame()).toContain("> Continue (tab)");
  });

  it("leave the queue when their subagent stops", async () => {
    await start(
      { subagent: "first", command: "npm test" },
      { subagent: "second", command: "npm run build" },
      { subagent: "third", command: "npm run lint" },
    );
    stop.second();
    await shows("first", 2);
    stop.first();
    await shows("third", 1);
    await press(TAB);
    await until(() => expect(ran).toEqual(["npm run lint"]));
  });

  it("all go when the user stops the turn", async () => {
    await start(
      { subagent: "first", command: "npm test" },
      { subagent: "second", command: "npm run build" },
    );
    await press(ESCAPE);
    await until(() => expect(frame()).toContain("INPUT"));
    expect(toolPermissionManager.getPendingRequestIds()).toEqual([]);
    expect(app!.frames.join()).not.toContain("Subagent second asks");
    expect(ran).toEqual([]);
  });

  it("aren't asked once a saved rule covers them", async () => {
    await start(
      { subagent: "first", command: "npm test" },
      { subagent: "covered", command: "npm test -- auth" },
      { subagent: "other", command: "npm run build" },
      // The rule doesn't lift this one's own limit
      { subagent: "reader", command: "npm test -- api", readonly: true },
    );
    await press(SHIFT_TAB);
    await shows("other", 2);
    await until(() =>
      expect(ran.toSorted()).toEqual(["npm test", "npm test -- auth"]),
    );
    expect(app!.frames.join()).not.toContain("Subagent covered asks");

    await press(TAB);
    await shows("reader", 1);
  });
});
