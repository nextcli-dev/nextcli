import * as http from "http";
import type { AddressInfo } from "net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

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
});

describe("createServeClient", () => {
  let server: http.Server;
  let baseUrl: string;
  let received: Array<{ method?: string; url?: string; body?: unknown }>;
  let nextResponse: { status: number; body: unknown; raw?: string };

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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    received = [];
    nextResponse = { status: 200, body: {} };
  });

  it("calls every serve endpoint under a normalized base path", async () => {
    const client = createServeClient(baseUrl);
    expect(client.baseUrl).not.toMatch(/\/$/);

    nextResponse = { status: 200, body: { isProcessing: false } };
    await client.getState();

    nextResponse = { status: 200, body: { queued: true, position: 1 } };
    expect(await client.sendMessage("hello")).toEqual({
      queued: true,
      position: 1,
    });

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
});
