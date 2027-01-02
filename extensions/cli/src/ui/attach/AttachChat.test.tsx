import * as http from "http";
import type { AddressInfo } from "net";

import { render } from "ink-testing-library";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createServeClient } from "../../attach/serveClient.js";
import type { ServeSnapshot } from "../../session.js";
import { BackgroundSubagentState } from "../../subagent/background.js";

import { AttachChat } from "./AttachChat.js";

const ENTER = "\r";
const ESCAPE = "\u001b";
const TAB = "\t";
const SHIFT_TAB = "\u001b[Z";

interface MockServe {
  url: string;
  state: ServeSnapshot;
  diffResponse: { status: number; body: Record<string, unknown> };
  permissionResponse: Record<string, unknown>;
  failState: boolean;
  messages: string[];
  permissions: Array<Record<string, unknown>>;
  pauses: number;
  stoppedSubagents: string[];
  exits: number;
  close: () => Promise<void>;
}

function makeSnapshot(overrides: Partial<ServeSnapshot> = {}): ServeSnapshot {
  return {
    session: {
      sessionId: "sess-1",
      title: "Serve session",
      workspaceDirectory: "/remote/server/project-alpha",
      history: [],
      usage: { totalCost: 0.0123, promptTokens: 100, completionTokens: 50 },
    },
    mode: "normal",
    modelTitle: "Serve Model X",
    isProcessing: false,
    isCompacting: false,
    context: {
      used: 4_000,
      window: 100_000,
      percentage: 4,
      nearThreshold: false,
    },
    messageQueueLength: 0,
    pendingPermission: null,
    pendingPermissions: [],
    subagents: [],
    ...overrides,
  };
}

async function startMockServe(
  initial?: Partial<ServeSnapshot>,
): Promise<MockServe> {
  const mock: MockServe = {
    url: "",
    state: makeSnapshot(initial),
    diffResponse: {
      status: 200,
      body: {
        diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+const x = 1;\n",
      },
    },
    permissionResponse: { success: true, approved: true },
    failState: false,
    messages: [],
    permissions: [],
    pauses: 0,
    stoppedSubagents: [],
    exits: 0,
    close: async () => {},
  };

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (req.method === "GET" && req.url === "/state") {
        if (mock.failState) {
          send(503, { error: "server restarting" });
          return;
        }
        send(200, mock.state);
        return;
      }
      if (req.method === "POST" && req.url === "/message") {
        mock.messages.push(body.message);
        mock.state = {
          ...mock.state,
          session: {
            ...mock.state.session,
            history: [
              ...mock.state.session.history,
              {
                message: { role: "user", content: body.message },
                contextItems: [],
              },
            ],
          },
        };
        send(200, { queued: true, position: 1 });
        return;
      }
      if (req.method === "POST" && req.url === "/permission") {
        mock.permissions.push(body);
        mock.state = {
          ...mock.state,
          pendingPermissions: mock.state.pendingPermissions.filter(
            (p) => p.requestId !== body.requestId,
          ),
          pendingPermission:
            mock.state.pendingPermissions.find(
              (p) => p.requestId !== body.requestId,
            ) ?? null,
        };
        send(200, {
          success: true,
          approved: body.approved,
          ...mock.permissionResponse,
        });
        return;
      }
      if (req.method === "POST" && req.url === "/pause") {
        mock.pauses += 1;
        mock.state = { ...mock.state, isProcessing: false };
        send(200, { success: true, message: "Agent run paused" });
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/subagents/")) {
        const id = decodeURIComponent(req.url.split("/")[2]);
        mock.stoppedSubagents.push(id);
        mock.state = {
          ...mock.state,
          subagents: mock.state.subagents.map((s) =>
            s.id === id ? { ...s, state: BackgroundSubagentState.Stopped } : s,
          ),
        };
        send(200, { success: true });
        return;
      }
      if (req.method === "GET" && req.url === "/diff") {
        send(mock.diffResponse.status, mock.diffResponse.body);
        return;
      }
      if (req.method === "POST" && req.url === "/exit") {
        mock.exits += 1;
        send(200, { success: true, message: "Server shutting down" });
        return;
      }
      send(404, { error: "Not found" });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  mock.url = `http://127.0.0.1:${port}`;
  mock.close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  return mock;
}

function until<T>(check: () => T | Promise<T>) {
  return vi.waitFor(check, { timeout: 5_000 });
}

describe("AttachChat", () => {
  let mock: MockServe;
  let app: ReturnType<typeof render> | undefined;

  beforeEach(async () => {
    mock = await startMockServe();
  });

  afterEach(async () => {
    app?.unmount();
    app = undefined;
    await mock.close();
  });

  it("renders status bar from serve state (not client cwd) and posts initialPrompt", async () => {
    mock.state = makeSnapshot({
      mode: "plan",
      modelTitle: "Serve Model X",
      session: {
        sessionId: "sess-1",
        title: "Test",
        workspaceDirectory: "/remote/server/project-alpha",
        history: [
          {
            message: { role: "assistant", content: "Ready on server" },
            contextItems: [],
          },
        ],
        usage: { totalCost: 0, promptTokens: 0, completionTokens: 0 },
      },
    });
    const client = createServeClient(mock.url);
    app = render(
      <AttachChat
        client={client}
        initialPrompt="Check status"
        pollIntervalMs={20}
      />,
    );

    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).toContain("Ready on server");
      expect(frame).toContain("Check status");
      expect(frame).toContain("plan");
      expect(frame).toContain("Serve Model X");
      expect(frame).toContain("Context 4%");
      expect(frame).toContain(new URL(mock.url).host);
      expect(frame).not.toContain(process.cwd());
    });
    expect(mock.messages).toEqual(["Check status"]);
  });

  it("renders server workspaceDirectory in normal mode instead of client cwd", async () => {
    const client = createServeClient(mock.url);
    app = render(<AttachChat client={client} pollIntervalMs={20} />);

    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).toContain("project-alpha");
      expect(frame).not.toContain(process.cwd());
    });
  });

  it("sends user messages via POST /message and interrupts with Escape via POST /pause", async () => {
    const client = createServeClient(mock.url);
    app = render(<AttachChat client={client} pollIntervalMs={20} />);

    await until(() => expect(app!.lastFrame()).toContain("Serve Model X"));

    app.stdin.write("Fix the bug");
    await until(() => expect(app!.lastFrame()).toContain("Fix the bug"));
    app.stdin.write(ENTER);

    await until(() => expect(mock.messages).toEqual(["Fix the bug"]));

    // Server begins processing -> Escape sends POST /pause
    mock.state = { ...mock.state, isProcessing: true };
    await until(() => expect(app!.lastFrame()).toContain("esc to interrupt"));
    app.stdin.write(ESCAPE);

    await until(() => expect(mock.pauses).toBe(1));
  });

  it("answers permission queue with approve, remember, and foreground/background reject", async () => {
    const foregroundAsk = {
      requestId: "req-fg",
      toolName: "Write",
      toolArgs: { filepath: "a.txt", content: "hi" },
      timestamp: Date.now(),
      hasDynamicEvaluation: false,
    };
    const backgroundAsk = {
      requestId: "req-bg",
      toolName: "Bash",
      toolArgs: { command: "npm test" },
      timestamp: Date.now(),
      hasDynamicEvaluation: true,
      subagent: { name: "tester", toolCallId: "call_sub", background: true },
    };
    mock.state = makeSnapshot({
      pendingPermission: foregroundAsk,
      pendingPermissions: [foregroundAsk, backgroundAsk],
    });
    mock.permissionResponse = { remembered: false };

    const client = createServeClient(mock.url);
    app = render(<AttachChat client={client} pollIntervalMs={20} />);

    // First ask: Shift+Tab -> approve + remember: true
    await until(() => expect(app!.lastFrame()).toContain("a.txt"));
    app.stdin.write(SHIFT_TAB);

    await until(() =>
      expect(mock.permissions).toEqual([
        { requestId: "req-fg", approved: true, remember: true },
      ]),
    );
    await until(() =>
      expect(app!.lastFrame()).toContain("could not save rule"),
    );

    // Second ask is a background subagent: Esc rejects WITHOUT stopStream
    await until(() => expect(app!.lastFrame()).toContain("Subagent tester"));
    app.stdin.write(ESCAPE);

    await until(() =>
      expect(mock.permissions).toEqual([
        { requestId: "req-fg", approved: true, remember: true },
        { requestId: "req-bg", approved: false },
      ]),
    );

    // New foreground ask: Esc rejects WITH stopStream: true
    const secondFg = {
      requestId: "req-fg-2",
      toolName: "Edit",
      toolArgs: { filepath: "b.txt" },
      timestamp: Date.now(),
      hasDynamicEvaluation: false,
    };
    mock.state = {
      ...mock.state,
      pendingPermission: secondFg,
      pendingPermissions: [secondFg],
    };
    await until(() => expect(app!.lastFrame()).toContain("b.txt"));
    app.stdin.write(ESCAPE);

    await until(() =>
      expect(mock.permissions[2]).toEqual({
        requestId: "req-fg-2",
        approved: false,
        stopStream: true,
      }),
    );

    // Tab approves once without remember
    const thirdFg = {
      requestId: "req-fg-3",
      toolName: "Write",
      toolArgs: { filepath: "c.txt", content: "ok" },
      timestamp: Date.now(),
      hasDynamicEvaluation: false,
    };
    mock.state = {
      ...mock.state,
      pendingPermission: thirdFg,
      pendingPermissions: [thirdFg],
    };
    await until(() => expect(app!.lastFrame()).toContain("c.txt"));
    app.stdin.write(TAB);

    await until(() =>
      expect(mock.permissions[3]).toEqual({
        requestId: "req-fg-3",
        approved: true,
      }),
    );
  });

  it("shows subagent panel, opens /jobs, and stops a subagent via POST /subagents/:id/stop", async () => {
    mock.state = makeSnapshot({
      subagents: [
        {
          id: "subagent_1",
          name: "tester",
          task: "Run tests",
          state: BackgroundSubagentState.Running,
          toolCallId: "call_1",
          startedAt: Date.now(),
          progress: "● Bash(npm test)",
          cost: 0.005,
        },
      ],
    });
    const client = createServeClient(mock.url);
    app = render(<AttachChat client={client} pollIntervalMs={20} />);

    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).toContain("Subagents: 1 running");
      expect(frame).toContain("tester (Run tests)");
    });

    app.stdin.write("/jobs");
    await until(() => expect(app!.lastFrame()).toContain("/jobs"));
    app.stdin.write(ENTER);

    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).toContain("Background Jobs (1)");
      expect(frame).toContain("subagent_1");
    });

    // Open detail view and press x to stop
    app.stdin.write(ENTER);
    await until(() => expect(app!.lastFrame()).toContain("Subagent tester"));
    app.stdin.write("x");

    await until(() => expect(mock.stoppedSubagents).toEqual(["subagent_1"]));
    await until(() => expect(app!.lastFrame()).toContain("stopped"));
  });

  it("stops all running subagents with 'a' in /jobs and forwards typing at a background ask to input", async () => {
    const bgAsk = {
      requestId: "req-bg-type",
      toolName: "Bash",
      toolArgs: { command: "npm test" },
      timestamp: Date.now(),
      hasDynamicEvaluation: true,
      subagent: { name: "tester", toolCallId: "call_1", background: true },
    };
    mock.state = makeSnapshot({
      pendingPermission: bgAsk,
      pendingPermissions: [bgAsk],
      subagents: [
        {
          id: "subagent_1",
          name: "tester",
          task: "Run tests",
          state: BackgroundSubagentState.Running,
          toolCallId: "call_1",
          startedAt: Date.now(),
          progress: "Working",
          cost: 0,
        },
        {
          id: "subagent_2",
          name: "linter",
          task: "Run lint",
          state: BackgroundSubagentState.Running,
          toolCallId: "call_2",
          startedAt: Date.now(),
          progress: "Working",
          cost: 0,
        },
      ],
    });
    const client = createServeClient(mock.url);
    app = render(<AttachChat client={client} pollIntervalMs={20} />);

    // Typing at a background subagent's prompt moves input to UserInput without answering
    await until(() => expect(app!.lastFrame()).toContain("Subagent tester"));
    app.stdin.write("/jobs");
    await until(() => expect(app!.lastFrame()).toContain("/jobs"));
    expect(mock.permissions).toEqual([]);
    app.stdin.write(ENTER);

    await until(() =>
      expect(app!.lastFrame()).toContain("Background Jobs (2)"),
    );
    app.stdin.write("a");

    await until(() =>
      expect([...mock.stoppedSubagents].sort()).toEqual([
        "subagent_1",
        "subagent_2",
      ]),
    );
  });

  it("opens /diff overlay from GET /diff and handles /diff errors gracefully", async () => {
    const client = createServeClient(mock.url);
    app = render(<AttachChat client={client} pollIntervalMs={20} />);

    await until(() => expect(app!.lastFrame()).toContain("Serve Model X"));

    app.stdin.write("/diff");
    await until(() => expect(app!.lastFrame()).toContain("/diff"));
    app.stdin.write(ENTER);

    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).toContain("Git Diff");
      expect(frame).toContain("const x = 1;");
    });

    // Close overlay with Escape (let DiffViewer's useInput subscribe first)
    await new Promise((resolve) => setTimeout(resolve, 25));
    app.stdin.write(ESCAPE);
    await until(() => expect(app!.lastFrame()).not.toContain("Git Diff"));

    // 404 error shows notice instead of opening diff viewer
    mock.diffResponse = {
      status: 404,
      body: { error: "Not in a git repository", diff: "" },
    };
    app.stdin.write("/diff");
    await until(() => expect(app!.lastFrame()).toContain("/diff"));
    app.stdin.write(ENTER);

    await until(() =>
      expect(app!.lastFrame()).toContain("Not in a git repository"),
    );
  });

  it("posts POST /exit on /exit and leaves the TUI", async () => {
    const onExit = vi.fn();
    const client = createServeClient(mock.url);
    app = render(
      <AttachChat client={client} onExit={onExit} pollIntervalMs={20} />,
    );

    await until(() => expect(app!.lastFrame()).toContain("Serve Model X"));

    app.stdin.write("/exit");
    await until(() => expect(app!.lastFrame()).toContain("/exit"));
    app.stdin.write(ENTER);

    await until(() => {
      expect(mock.exits).toBe(1);
      expect(onExit).toHaveBeenCalledOnce();
    });
  });

  it("shows a disconnect banner when polling fails and recovers when the server returns", async () => {
    const client = createServeClient(mock.url);
    app = render(<AttachChat client={client} pollIntervalMs={20} />);

    await until(() => expect(app!.lastFrame()).toContain("Serve Model X"));

    mock.failState = true;
    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).toContain("Connection error");
      expect(frame).toContain("Disconnected");
    });

    mock.failState = false;
    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).not.toContain("Connection error");
      expect(frame).not.toContain("Disconnected");
    });
  });
});
