import * as net from "net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { toolPermissionManager } from "../permissions/permissionManager.js";
import { rememberToolApproval } from "../permissions/policyWriter.js";
import { services } from "../services/index.js";
import type { StreamCallbacks } from "../stream/streamChatResponse.types.js";
import { gracefulExit } from "../util/exit.js";

import { serve } from "./serve.js";

vi.mock("../permissions/policyWriter.js", () => ({
  rememberToolApproval: vi.fn(),
}));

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
          async () => allowed.has(command),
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
        ask(secondCommand, "second"),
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
const allowed = new Set<string>();
let secondCommand: string;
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
async function startTurn(command = "npm run build") {
  for (const name of Object.keys(answers)) delete answers[name];
  allowed.clear();
  secondCommand = command;
  vi.mocked(rememberToolApproval).mockReset();
  await post("/message", { message: "Go" });
  return until(async () => {
    const state = await getState();
    expect(state.pendingPermissions).toHaveLength(2);
    return state;
  });
}

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(services.toolPermissions, "reloadPermissions").mockResolvedValue();
  const port = await freePort();
  base = `http://localhost:${port}`;
  await serve(undefined, { port: String(port) });
  await until(async () => expect(await getState()).toBeDefined());
});

afterAll(async () => {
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
      hasDynamicEvaluation: true,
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

  it("rejects invalid decisions and empty messages without consuming the pending call", async () => {
    const {
      pendingPermission: { requestId },
    } = await startTurn();
    for (const decision of [
      { approved: "false" },
      { approved: true, stopStream: true },
      { approved: false, remember: true },
      { approved: true, remember: "yes" },
      { approved: false, stopStream: 1 },
    ]) {
      expect(
        (await post("/permission", { requestId, ...decision })).status,
      ).toBe(400);
    }
    expect((await post("/message", { message: "" })).status).toBe(400);
    expect(await getState()).toMatchObject({
      isProcessing: true,
      pendingPermission: { requestId },
      messageQueueLength: 0,
    });
    await post("/pause");
    await until(() => expect(answers).toEqual({ first: false, second: false }));
  });

  it("rejects and pauses in one decision, withdrawing the sibling request", async () => {
    const {
      pendingPermission: { requestId },
    } = await startTurn();
    expect(
      await post("/permission", {
        requestId,
        approved: false,
        stopStream: true,
      }),
    ).toEqual({
      status: 200,
      body: { success: true, approved: false },
    });
    expect(await getState()).toMatchObject({
      isProcessing: false,
      pendingPermissions: [],
    });
    await until(() => expect(answers).toEqual({ first: false, second: false }));
  });

  it("serializes overlapping saves even when both calls are already approved", async () => {
    const {
      pendingPermissions: [first, second],
    } = await startTurn();
    const saving = Promise.withResolvers<string[]>();
    vi.mocked(rememberToolApproval)
      .mockReturnValueOnce(saving.promise)
      .mockResolvedValueOnce(["Bash(npm run*)"]);
    const save = (requestId: string) =>
      post("/permission", { requestId, approved: true, remember: true });
    const firstSave = save(first.requestId);
    await until(() => expect(rememberToolApproval).toHaveBeenCalledOnce());
    const secondSave = save(second.requestId);
    try {
      // Both HTTP handlers have consumed their requests, but the first write
      // is still open. The second must not read the old file.
      await until(() => expect(answers).toEqual({ first: true, second: true }));
      expect(rememberToolApproval).toHaveBeenCalledOnce();
    } finally {
      saving.resolve(["Bash(npm test*)"]);
    }
    for (const result of await Promise.all([firstSave, secondSave])) {
      expect(result).toMatchObject({ status: 200, body: { remembered: true } });
    }
    expect(rememberToolApproval).toHaveBeenCalledTimes(2);
  });

  it("remembers only the server's call and approves a sibling covered by the reloaded rule", async () => {
    const { pendingPermission: first } = await startTurn("npm test");
    vi.mocked(rememberToolApproval).mockResolvedValueOnce(["Bash(npm test*)"]);
    vi.mocked(
      services.toolPermissions.reloadPermissions,
    ).mockImplementationOnce(async () => {
      allowed.add("npm test");
    });
    const decision = {
      requestId: first.requestId,
      approved: true,
      remember: true,
      toolName: "Write",
    };
    expect((await post("/permission", decision)).body).toEqual({
      success: true,
      approved: true,
      remembered: true,
    });
    expect(rememberToolApproval).toHaveBeenCalledWith(
      "Bash",
      { command: "npm test" },
      services.toolPermissions.getPermissions(),
    );
    expect((await getState()).pendingPermissions).toEqual([]);
    await until(() => expect(answers).toEqual({ first: true, second: true }));
    expect((await post("/permission", decision)).status).toBe(400);
    expect(rememberToolApproval).toHaveBeenCalledOnce();
  });

  it("approves just once when the writer declines to save a rule", async () => {
    const { pendingPermission: first } = await startTurn("npm test");
    vi.mocked(services.toolPermissions.reloadPermissions).mockClear();
    vi.mocked(rememberToolApproval).mockResolvedValueOnce(undefined);
    expect(
      (
        await post("/permission", {
          requestId: first.requestId,
          approved: true,
          remember: true,
        })
      ).body,
    ).toEqual({
      success: true,
      approved: true,
      remembered: false,
    });
    expect(services.toolPermissions.reloadPermissions).not.toHaveBeenCalled();
    expect((await getState()).pendingPermissions).toHaveLength(1);
    await post("/pause");
    await until(() => expect(answers).toEqual({ first: true, second: false }));
  });
});
