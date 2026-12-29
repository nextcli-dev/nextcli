import * as net from "net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { toolPermissionManager } from "../permissions/permissionManager.js";
import type { StreamCallbacks } from "../stream/streamChatResponse.types.js";

// The real server and permission manager. Only the turn is scripted: two
// subagents ask at the same time.
vi.mock("../stream/streamChatResponse.js", () => ({
  streamChatResponse: vi.fn(
    async (
      _history: unknown,
      _model: unknown,
      _llmApi: unknown,
      controller: AbortController,
      callbacks: StreamCallbacks,
    ) => {
      const ask = async (command: string, name: string) => {
        const answer = toolPermissionManager.requestPermission(
          { name: "Bash", arguments: { command } },
          controller.signal,
        );
        callbacks.onToolPermissionRequest!(
          "Bash",
          { command },
          toolPermissionManager.getPendingRequestIds().at(-1)!,
          undefined,
          { name, toolCallId: name },
        );
        answers[name] = (await answer).approved;
      };
      await Promise.all([
        ask("npm test", "first"),
        ask("npm run build", "second"),
      ]);
      return "DONE";
    },
  ),
}));
vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  const state = {
    config: { name: "test" },
    llmApi: {},
    model: { provider: "openai", model: "gpt-4" },
  };
  return {
    ...actual,
    initializeServices: vi.fn(),
    getService: vi.fn(async () => state),
  };
});

vi.mock("../util/exit.js", () => ({
  gracefulExit: vi.fn(async () => {}),
  updateAgentMetadata: vi.fn(async () => {}),
}));

// Room for slow CI runners
const until = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: 10_000 });

const answers: Record<string, boolean> = {};
let base: string;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const post = async (route: string, body: object = {}) => {
  const response = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

const getState = async () => (await fetch(`${base}/state`)).json();

/** Starts a turn and waits until both subagents ask */
async function startTurn() {
  for (const name of Object.keys(answers)) delete answers[name];
  await post("/message", { message: "Go" });
  return until(async () => {
    const state = await getState();
    expect(state.pendingPermissions).toHaveLength(2);
    return state;
  });
}

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { serve } = await import("./serve.js");
  const port = await freePort();
  base = `http://localhost:${port}`;
  await serve(undefined, { port: String(port) });
  await until(async () => expect(await getState()).toBeDefined());
});

afterAll(async () => {
  const { gracefulExit } = await import("../util/exit.js");
  await post("/exit");
  // Called once the server is closed
  await until(() => expect(gracefulExit).toHaveBeenCalled());
  vi.restoreAllMocks();
});

describe("cn serve with two calls waiting for approval", () => {
  it("lists both, keeps the first as pendingPermission, and takes either's answer", async () => {
    const state = await startTurn();
    const [first, second] = state.pendingPermissions;
    expect(first).toMatchObject({
      toolArgs: { command: "npm test" },
      subagent: { name: "first" },
    });
    expect(second).toMatchObject({
      toolArgs: { command: "npm run build" },
      subagent: { name: "second" },
    });
    expect(state.pendingPermission).toEqual(first);

    const refused = { requestId: second.requestId, approved: false };
    expect(await post("/permission", refused)).toMatchObject({ status: 200 });
    expect(await getState()).toMatchObject({
      pendingPermission: first,
      pendingPermissions: [first],
    });
    // It was answered already
    expect(await post("/permission", refused)).toMatchObject({
      status: 400,
      body: { error: "Invalid request ID" },
    });

    await post("/permission", { requestId: first.requestId, approved: true });
    expect(await getState()).toMatchObject({
      pendingPermission: null,
      pendingPermissions: [],
    });
    await until(() => expect(answers).toEqual({ first: true, second: false }));
    await until(async () =>
      expect((await getState()).isProcessing).toBe(false),
    );
  });

  it("takes both back on /pause", async () => {
    await startTurn();
    await post("/pause");
    expect(await getState()).toMatchObject({
      pendingPermission: null,
      pendingPermissions: [],
    });
    await until(() => expect(answers).toEqual({ first: false, second: false }));
  });
});
