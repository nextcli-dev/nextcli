import * as http from "http";
import type { AddressInfo } from "net";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  createServeClient,
  DEFAULT_SERVE_URL,
  normalizeServeUrl,
  ServeHttpError,
} from "./serveClient.js";

describe("normalizeServeUrl", () => {
  it("defaults to localhost:8000 and strips trailing slashes", () => {
    expect(normalizeServeUrl()).toBe(DEFAULT_SERVE_URL);
    expect(normalizeServeUrl("   ")).toBe(DEFAULT_SERVE_URL);
    expect(normalizeServeUrl("http://127.0.0.1:8000/")).toBe(
      "http://127.0.0.1:8000",
    );
    expect(normalizeServeUrl("https://host.example/proxy/agent///")).toBe(
      "https://host.example/proxy/agent",
    );
  });

  it("rejects invalid URLs, non-http protocols, and query/hash fragments", () => {
    expect(() => normalizeServeUrl("not-a-url")).toThrow(/Invalid serve URL/);
    expect(() => normalizeServeUrl("ftp://127.0.0.1:8000")).toThrow(
      /Unsupported URL protocol/,
    );
    expect(() => normalizeServeUrl("http://127.0.0.1:8000?token=1")).toThrow(
      /query string or fragment/,
    );
    expect(() => normalizeServeUrl("http://127.0.0.1:8000#sec")).toThrow(
      /query string or fragment/,
    );
  });

  it("rejects credentials without printing the password", () => {
    for (const url of [
      "https://user:hunter2@host.example/agent",
      "https://user@host.example",
      "https://:hunter2@host.example?token=1",
    ]) {
      expect(() => normalizeServeUrl(url)).toThrow(
        /^Invalid serve URL\. URL must not include a username or password\.$/,
      );
    }
  });
});

const EMPTY_STATE = {
  session: { history: [] },
  pendingPermissions: [],
  subagents: [],
};

describe("createServeClient", () => {
  let server: http.Server;
  let baseUrl: string;
  let received: Array<{ method?: string; url?: string; body?: unknown }>;
  let nextResponse: {
    status: number;
    body: unknown;
    raw?: string;
    hang?: boolean;
  };

  beforeAll(async () => {
    received = [];
    nextResponse = { status: 200, body: {} };
    server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (chunk) => {
        data += chunk;
      });
      req.on("end", () => {
        received.push({
          method: req.method,
          url: req.url,
          body: data ? JSON.parse(data) : undefined,
        });
        if (nextResponse.hang) {
          return;
        }
        res.writeHead(nextResponse.status, {
          "Content-Type": "application/json",
        });
        res.end(nextResponse.raw ?? JSON.stringify(nextResponse.body));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}/prefix/`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // fetch may keep a spare connection open, which close() waits for
      server.closeAllConnections();
    });
  });

  beforeEach(() => {
    received = [];
    nextResponse = { status: 200, body: {} };
  });

  it("calls every serve endpoint under a normalized base path", async () => {
    const client = createServeClient(baseUrl);
    expect(client.baseUrl).not.toMatch(/\/$/);

    nextResponse = { status: 200, body: EMPTY_STATE };
    expect(await client.getState()).toEqual(EMPTY_STATE);

    nextResponse = { status: 200, body: { queued: true, position: 1 } };
    expect(await client.sendMessage("hello")).toEqual({
      queued: true,
      position: 1,
    });
    expect(
      await client.sendMessage("see this", [
        { placeholder: "[Image #1]", data: "cG5n" },
      ]),
    ).toEqual({ queued: true, position: 1 });
    nextResponse = {
      status: 200,
      body: { files: [{ path: "a.ts", displayName: "a.ts" }] },
    };
    expect(await client.searchFiles("a")).toEqual({
      files: [{ path: "a.ts", displayName: "a.ts" }],
    });
    nextResponse = { status: 200, body: { success: true } };
    expect(await client.refreshFiles()).toEqual({ success: true });
    nextResponse = { status: 200, body: { queued: true, position: 1 } };
    expect(await client.editMessage(0, "edited")).toEqual({
      queued: true,
      position: 1,
    });
    expect(await client.sendMessage("!ls", undefined, undefined, true)).toEqual(
      { queued: true, position: 1 },
    );

    nextResponse = {
      status: 200,
      body: { success: true, approved: true, remembered: true },
    };
    await client.answerPermission({
      requestId: "req-1",
      approved: true,
      remember: true,
      // Should be stripped on approval so the server never sees conflicting flags
      stopStream: true,
    });

    nextResponse = { status: 200, body: { success: true, approved: false } };
    await client.answerPermission({
      requestId: "req-2",
      approved: false,
      remember: true,
      stopStream: true,
    });

    nextResponse = { status: 200, body: { success: true, message: "Paused" } };
    await client.pause();

    nextResponse = { status: 200, body: { success: true } };
    await client.stopSubagent("sub/1");

    nextResponse = { status: 200, body: { diff: "+line" } };
    expect(await client.getDiff()).toEqual({ diff: "+line" });

    nextResponse = {
      status: 200,
      body: { success: true, message: "Server shutting down" },
    };
    await client.exitServer();

    expect(received).toEqual([
      { method: "GET", url: "/prefix/state", body: undefined },
      { method: "POST", url: "/prefix/message", body: { message: "hello" } },
      {
        method: "POST",
        url: "/prefix/message",
        body: {
          message: "see this",
          images: [{ placeholder: "[Image #1]", data: "cG5n" }],
        },
      },
      { method: "GET", url: "/prefix/files?q=a", body: undefined },
      { method: "POST", url: "/prefix/files/refresh", body: {} },
      {
        method: "POST",
        url: "/prefix/edit",
        body: { fromIndex: 0, message: "edited" },
      },
      {
        method: "POST",
        url: "/prefix/message",
        body: { message: "!ls", shell: true },
      },
      {
        method: "POST",
        url: "/prefix/permission",
        body: { requestId: "req-1", approved: true, remember: true },
      },
      {
        method: "POST",
        url: "/prefix/permission",
        body: { requestId: "req-2", approved: false, stopStream: true },
      },
      { method: "POST", url: "/prefix/pause", body: {} },
      { method: "POST", url: "/prefix/subagents/sub%2F1/stop", body: {} },
      { method: "GET", url: "/prefix/diff", body: undefined },
      { method: "POST", url: "/prefix/exit", body: {} },
    ]);
  });

  it("throws ServeHttpError with the server error message on non-2xx responses", async () => {
    const client = createServeClient(baseUrl);
    nextResponse = {
      status: 400,
      body: { error: "Invalid request ID" },
    };

    await expect(
      client.answerPermission({ requestId: "stale", approved: true }),
    ).rejects.toEqual(
      expect.objectContaining({
        name: "ServeHttpError",
        status: 400,
        message: "Invalid request ID",
      }),
    );

    nextResponse = { status: 500, body: null, raw: "upstream error" };
    const err = await client.getDiff().catch((e) => e);
    expect(err).toBeInstanceOf(ServeHttpError);
    expect(err.status).toBe(500);
    expect(err.message).toBe("upstream error");
  });

  it.each([200, 204])("rejects an empty %i response", async (status) => {
    nextResponse = { status, body: null, raw: "" };

    await expect(createServeClient(baseUrl).getState()).rejects.toThrow(
      "Empty response from server",
    );
  });

  it.each([
    null,
    [],
    "ok",
    {},
    { status: "ok" },
    { ...EMPTY_STATE, session: null },
    { ...EMPTY_STATE, session: { history: {} } },
    { ...EMPTY_STATE, pendingPermissions: undefined },
    { ...EMPTY_STATE, subagents: {} },
  ])("rejects a /state that isn't a serve session: %j", async (body) => {
    nextResponse = { status: 200, body };

    await expect(createServeClient(baseUrl).getState()).rejects.toThrow(
      "not a cn serve session",
    );
  });

  it("cancels a request through its signal", async () => {
    nextResponse = { status: 200, body: null, hang: true };
    const client = createServeClient(baseUrl);

    for (const request of [
      (signal: AbortSignal) => client.getState(signal),
      (signal: AbortSignal) => client.exitServer(signal),
      (signal: AbortSignal) => client.getDiff(signal),
      (signal: AbortSignal) => client.sendMessage("hello", undefined, signal),
    ]) {
      received = [];
      const controller = new AbortController();
      const answer = request(controller.signal);
      await vi.waitFor(() => expect(received).toHaveLength(1));
      controller.abort();
      await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    }
  });

  it("gives up on a server that doesn't answer /state or /exit", async () => {
    nextResponse = { status: 200, body: null, hang: true };
    const client = createServeClient(baseUrl, { timeoutMs: 50 });

    await expect(client.getState()).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await expect(client.exitServer()).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });
});
