import * as http from "http";
import type { AddressInfo } from "net";
import { once } from "node:events";

import { normalizeQuestionArgs } from "@nextcli/ask-question";
import { render } from "ink-testing-library";
import React from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { createServeClient } from "../../attach/serveClient.js";
import type { ServeSnapshot } from "../../session.js";
import { BackgroundSubagentState } from "../../subagent/background.js";
import { settled } from "../../test-helpers/settled.js";
import { renderInTty } from "../../test-helpers/ttyRender.js";
import { escapeEvents } from "../../util/cli.js";

import { AttachChat } from "./AttachChat.js";

const ENTER = "\r";
const ESCAPE = "\u001b";
const TAB = "\t";
const SHIFT_TAB = "\u001b[Z";

interface ErrorResponse {
  status: number;
  error: string;
}

interface MockServe {
  url: string;
  state: ServeSnapshot;
  diffResponse: { status: number; body: Record<string, unknown> };
  permissionResponse: Record<string, unknown>;
  /** Refuses the answers, and keeps the requests pending */
  permissionError?: ErrorResponse;
  exitError?: ErrorResponse;
  editError?: ErrorResponse;
  /** By subagent id */
  stopErrors: Record<string, ErrorResponse>;
  failState: boolean;
  /** Leaves GET /state without an answer */
  hangState: boolean;
  /** Answers the request hangState left, and those after it */
  releaseState: () => void;
  currentModel: string;
  /** GET /state requests without an answer, and how many the client dropped */
  hungStates: number;
  droppedStates: number;
  messages: string[];
  commands: { command: string; arg?: string }[];
  answers: unknown[];
  restores: unknown[];
  acceptsQuestions: boolean;
  /** Refuses the answers, and keeps the question pending */
  questionError?: ErrorResponse;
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
    stopErrors: {},
    failState: false,
    hangState: false,
    hungStates: 0,
    releaseState: () => {},
    currentModel: "first",
    droppedStates: 0,
    messages: [],
    commands: [],
    answers: [],
    restores: [],
    acceptsQuestions: false,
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

      const refuse = ({ status, error }: ErrorResponse) =>
        send(status, { error });

      if (req.method === "GET" && req.url === "/state") {
        mock.acceptsQuestions = req.headers["x-nextcli-questions"] === "1";
        if (mock.hangState) {
          mock.hungStates += 1;
          mock.releaseState = () => {
            mock.hangState = false;
            send(200, mock.state);
          };
          res.on("close", () => {
            mock.droppedStates += 1;
          });
          return;
        }
        if (mock.failState) {
          send(503, { error: "server restarting" });
          return;
        }
        send(200, mock.state);
        return;
      }
      if (req.method === "POST" && req.url === "/question") {
        mock.answers.push(body);
        if (mock.questionError) {
          refuse(mock.questionError);
          return;
        }
        mock.state.pendingQuestion = null;
        send(200, { success: true });
        return;
      }
      if (req.method === "POST" && req.url === "/undo/preview") {
        mock.restores.push(body);
        send(200, {
          id: "confirm-1",
          fromIndex: 0,
          turns: 1,
          plan: {
            restore: ["server.txt"],
            delete: [],
            conflicts: [],
            skipped: [],
          },
        });
        return;
      }
      if (
        req.method === "POST" &&
        (req.url === "/undo" || req.url === "/redo")
      ) {
        mock.restores.push(body);
        mock.state.undo = { choices: [], redoId: "redo-1" };
        send(200, {
          message: req.url === "/undo" ? "Restored file" : "Re-applied turn",
        });
        return;
      }
      if (req.method === "POST" && req.url === "/command") {
        mock.commands.push(body);
        if (body.command === "model" && !body.arg) {
          send(200, {
            title: "Choose server model",
            choices: [
              { value: "first", label: "First" },
              { value: "second", label: "Second" },
            ].map((choice) => ({
              ...choice,
              selected: choice.value === mock.currentModel,
            })),
          });
        } else if (body.command === "context") {
          send(200, { report: "Server context report" });
        } else {
          send(200, { message: `Selected ${body.arg}` });
        }
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/files")) {
        const query = new URL(req.url, "http://attach.test").searchParams.get(
          "q",
        );
        send(200, {
          files: ["my notes.txt", 'the "old" notes.txt', "src/app.ts"]
            .filter((path) => !query || path.includes(query))
            .map((path) => ({ path, displayName: path })),
        });
        return;
      }
      if (req.method === "POST" && req.url === "/files/refresh") {
        send(200, { success: true });
        return;
      }
      if (req.method === "POST" && req.url === "/edit") {
        if (mock.editError) {
          send(mock.editError.status, { error: mock.editError.error });
          return;
        }
        mock.messages.push(`edit:${body.fromIndex}:${body.message}`);
        send(200, { queued: true, position: 1 });
        return;
      }
      if (req.method === "POST" && req.url === "/message") {
        mock.messages.push(body.shell ? `shell:${body.message}` : body.message);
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
        if (mock.permissionError) {
          refuse(mock.permissionError);
          return;
        }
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
        if (mock.stopErrors[id]) {
          refuse(mock.stopErrors[id]);
          return;
        }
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
        if (mock.exitError) {
          refuse(mock.exitError);
          return;
        }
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
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      // fetch may keep a spare connection open, which close() waits for
      server.closeAllConnections();
    });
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

  const frame = () => app!.lastFrame() ?? "";
  const shows = (...texts: string[]) =>
    until(() => texts.forEach((text) => expect(frame()).toContain(text)));
  /** One key or text, once the screen that shows listens for it */
  const press = async (input: string) => {
    await settled();
    app!.stdin.write(input);
  };
  const send = async (message: string) => {
    await press(message);
    await press(ENTER);
  };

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

    await send("Fix the bug");

    await until(() => expect(mock.messages).toEqual(["Fix the bug"]));

    // Server begins processing -> Escape sends POST /pause
    mock.state = { ...mock.state, isProcessing: true };
    await until(() => expect(app!.lastFrame()).toContain("esc to interrupt"));
    await press(ESCAPE);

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
    await press(SHIFT_TAB);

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
    await press(ESCAPE);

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
    await press(ESCAPE);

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
    await press(TAB);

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

    await send("/jobs");

    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).toContain("Background Jobs (1)");
      expect(frame).toContain("subagent_1");
    });

    // Open detail view and press x to stop
    await press(ENTER);
    await until(() => expect(app!.lastFrame()).toContain("Subagent tester"));
    await press("x");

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
    await press("/jobs");
    await until(() => expect(app!.lastFrame()).toContain("● /jobs"));
    expect(mock.permissions).toEqual([]);
    await press(ENTER);

    await until(() =>
      expect(app!.lastFrame()).toContain("Background Jobs (2)"),
    );
    await press("a");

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

    await send("/diff");

    await until(() => {
      const frame = app!.lastFrame() ?? "";
      expect(frame).toContain("Git Diff");
      expect(frame).toContain("const x = 1;");
    });

    await press(ESCAPE);
    await until(() => expect(app!.lastFrame()).not.toContain("Git Diff"));

    // 404 error shows notice instead of opening diff viewer
    mock.diffResponse = {
      status: 404,
      body: { error: "Not in a git repository", diff: "" },
    };
    await send("/diff");

    await until(() =>
      expect(app!.lastFrame()).toContain("Not in a git repository"),
    );
  });

  it("shows initialState before the first poll answers", async () => {
    mock.hangState = true;
    app = render(
      <AttachChat
        client={createServeClient(mock.url)}
        initialState={makeSnapshot({
          modelTitle: "Attached Model",
          isProcessing: true,
        })}
        pollIntervalMs={20}
      />,
    );

    await shows("Attached Model", "project-alpha", "esc to interrupt");
  });

  it("offers the serve commands for /, and completes them", async () => {
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("Serve Model X");

    await press("/");
    await shows(
      "View or stop background subagents",
      "Show git diff against main branch",
      "Shut down the serve session and exit",
      "Start a new chat",
      "Select a permission mode",
    );
    await press("\u001b[A");
    await shows("Switch models", "Preview and restore the last turn");

    await press("di");
    await press(TAB);
    await press("now");
    await shows("● /diff now");
  });

  it("sends the first message only after a poll that offers to answer questions", async () => {
    mock.hangState = true;
    app = render(
      <AttachChat
        client={createServeClient(mock.url)}
        pollIntervalMs={20}
        initialPrompt="Fix the tests"
      />,
    );
    await until(() => expect(mock.hungStates).toBe(1));
    expect(mock.acceptsQuestions).toBe(true);
    await settled();
    expect(mock.messages).toEqual([]);

    mock.releaseState();
    await until(() => expect(mock.messages).toEqual(["Fix the tests"]));
  });

  it("opens a menu on the server's current choice", async () => {
    mock.currentModel = "second";
    app = render(
      <AttachChat
        client={createServeClient(mock.url)}
        pollIntervalMs={20}
        initialPrompt="/model"
      />,
    );
    await shows("Choose server model");

    await press(ENTER);

    await shows("Selected second");
  });

  it("uses server choices, reports and Shift+Tab without adding chat turns", async () => {
    app = render(
      <AttachChat
        client={createServeClient(mock.url)}
        pollIntervalMs={20}
        initialPrompt="/model"
      />,
    );
    await shows("Choose server model", "First", "Second");
    await press("\u001b[B");
    await press(ENTER);
    await shows("Selected second");
    await press(SHIFT_TAB);
    await shows("Selected cycle");
    await send("/rename A new name");
    await shows("Selected A new name");
    await send("/context");
    await shows("Server context report");
    await press(ESCAPE);
    await shows("Ask anything");
    expect(mock.commands).toEqual([
      { command: "model" },
      { command: "model", arg: "second" },
      { command: "mode", arg: "cycle" },
      { command: "rename", arg: "A new name" },
      { command: "context" },
    ]);
    expect(mock.messages).toEqual([]);
  });

  it("advertises question support and answers the displayed request", async () => {
    mock.state.pendingQuestion = {
      requestId: "quiz-1",
      set: normalizeQuestionArgs({
        questions: [{ question: "Pick a color", options: ["Blue", "Red"] }],
      }),
    };
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("Pick a color", "Blue", "Red");
    expect(mock.acceptsQuestions).toBe(true);
    await press(ENTER);
    await shows("Ask anything");
    expect(mock.answers).toEqual([
      {
        requestId: "quiz-1",
        answers: {
          dismissed: false,
          answers: [{ status: "answered", selected: ["Blue"] }],
        },
      },
    ]);
    expect(mock.messages).toEqual([]);
  });

  it("asks the question again when the answer didn't reach the server", async () => {
    mock.questionError = { status: 503, error: "server restarting" };
    mock.state.pendingQuestion = {
      requestId: "quiz-1",
      set: normalizeQuestionArgs({
        questions: [{ question: "Pick a color", options: ["Blue", "Red"] }],
      }),
    };
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("Pick a color");
    await press(ENTER);
    await shows("server restarting", "Pick a color", "Blue", "Red");
    expect(mock.answers).toHaveLength(1);

    mock.questionError = undefined;
    await press(ENTER);
    await shows("Ask anything");
    expect(mock.answers).toHaveLength(2);
    expect(mock.answers[1]).toEqual(mock.answers[0]);
  });

  it.each([
    { change: "an undone turn", sessionId: "sess-1", left: 2 },
    { change: "another session", sessionId: "sess-2", left: 4 },
  ])(
    "clears the screen and prints the chat again after $change",
    async (to) => {
      const chat = (...texts: string[]) =>
        texts.map((content) => ({
          message: { role: "user" as const, content },
          contextItems: [],
        }));
      const history = chat(
        "first ask",
        "second ask",
        "third ask",
        "fourth ask",
      );
      mock.state.session.history = history;
      const { stdout, unmount } = renderInTty(
        <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
      );
      onTestFinished(() => unmount());
      await until(() => expect(stdout.outputSince()).toContain("fourth ask"));
      const mark = stdout.writes.length;

      mock.state = {
        ...mock.state,
        session: {
          ...mock.state.session,
          sessionId: to.sessionId,
          history: history.slice(0, to.left),
        },
      };

      // The old chat goes from the scrollback too
      await until(() => {
        const after = stdout.outputSince(mark);
        const cleared = after.split("\u001b[3J").at(1);
        expect(cleared).toContain("first ask");
      });
      expect(stdout.outputSince(mark).includes("fourth ask")).toBe(
        to.left === 4,
      );
    },
  );

  it("shows serve's restore preview, supports cancel, then sends only its confirmation ID and mode", async () => {
    mock.state.undo = { choices: [{ id: "choice-1", fromIndex: 0 }] };
    mock.state.session.history = [
      {
        message: { role: "user", content: "Change this file" },
        contextItems: [],
      },
    ];
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("Ask anything");
    await send("/undo");
    await shows("Undo turn from: Change this file", "server.txt");
    await press(ESCAPE);
    await shows("Ask anything");
    expect(mock.restores).toEqual([{ id: "choice-1" }]);
    await send("/undo");
    await shows("server.txt");
    await press("\u001b[B");
    await press(ENTER);
    await shows("Restored file");
    await send("/redo");
    await shows("Re-applied turn");
    expect(mock.restores.slice(1)).toEqual([
      { id: "choice-1" },
      { id: "confirm-1", mode: "code" },
      { id: "redo-1" },
    ]);
    expect(mock.messages).toEqual([]);
  });

  it("sends shell lines and @ picks to the server while it works", async () => {
    mock.state = makeSnapshot({ isProcessing: true });
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("esc to interrupt");

    await press("!ls");
    await shows("$ !ls");
    await press(ENTER);
    await until(() => expect(mock.messages).toEqual(["shell:!ls"]));

    await press("@src");
    await shows("src/app.ts");
    await press(ENTER);
    await press(ENTER);
    await until(() =>
      expect(mock.messages).toEqual(["shell:!ls", "@src/app.ts"]),
    );

    await press("@my");
    await shows("my notes.txt");
    await press(ENTER);
    await press(ENTER);
    await until(() =>
      expect(mock.messages).toEqual([
        "shell:!ls",
        "@src/app.ts",
        '@"my notes.txt"',
      ]),
    );

    // The server reads no escapes, so a path with " goes in the other quotes
    await press("@the");
    await shows('the "old" notes.txt');
    await press(ENTER);
    await press(ENTER);
    await until(() =>
      expect(mock.messages.at(-1)).toBe(`@'the "old" notes.txt'`),
    );
  });

  it("edits an earlier message on the server", async () => {
    mock.state = makeSnapshot({
      session: {
        ...makeSnapshot().session,
        history: [
          {
            message: { role: "user", content: "Original question" },
            contextItems: [],
          },
        ],
      },
    });
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("Original question");
    await settled();
    const firstEscape = once(escapeEvents, "user-escape");
    app!.stdin.write(ESCAPE);
    await firstEscape;
    const secondEscape = once(escapeEvents, "user-escape");
    app!.stdin.write(ESCAPE);
    await secondEscape;
    await shows("Edit Message (Rewind Conversation)");
    await press(ENTER);
    await press(" edited");
    await press(ENTER);
    await until(() =>
      expect(mock.messages).toEqual(["edit:0:Original question edited"]),
    );
  });

  it("opens /diff from the edit box", async () => {
    mock.state = makeSnapshot({
      session: {
        ...makeSnapshot().session,
        history: [
          {
            message: { role: "user", content: "Original question" },
            contextItems: [],
          },
        ],
      },
    });
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("Original question");
    await settled();
    const firstEscape = once(escapeEvents, "user-escape");
    app!.stdin.write(ESCAPE);
    await firstEscape;
    const secondEscape = once(escapeEvents, "user-escape");
    app!.stdin.write(ESCAPE);
    await secondEscape;
    await shows("Edit Message (Rewind Conversation)");
    await press(ENTER);
    await press("\u0015");
    await press("/diff");
    await press(ENTER);
    await shows("Git Diff");
  });

  it("keeps the editor open when the server rejects an edit", async () => {
    mock.state = makeSnapshot({
      session: {
        ...makeSnapshot().session,
        history: [
          {
            message: { role: "user", content: "Original question" },
            contextItems: [],
          },
        ],
      },
    });
    mock.editError = {
      status: 409,
      error: "Wait for the current turn to finish.",
    };
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("Original question");
    await settled();
    const firstEscape = once(escapeEvents, "user-escape");
    app!.stdin.write(ESCAPE);
    await firstEscape;
    const secondEscape = once(escapeEvents, "user-escape");
    app!.stdin.write(ESCAPE);
    await secondEscape;
    await shows("Edit Message (Rewind Conversation)");
    await press(ENTER);
    await press(" edited");
    await press(ENTER);
    await shows(
      "Failed to edit message: Wait for the current turn to finish.",
      "Original question edited",
    );
    expect(mock.messages).toEqual([]);
  });

  it("asks again when an answer didn't reach the server, but not when it was stale", async () => {
    const ask = {
      requestId: "req-1",
      toolName: "Write",
      toolArgs: { filepath: "a.txt", content: "hi" },
      timestamp: Date.now(),
      hasDynamicEvaluation: false,
    };
    mock.state = makeSnapshot({
      pendingPermission: ask,
      pendingPermissions: [ask],
    });
    mock.permissionError = { status: 502, error: "bad gateway" };
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );

    await shows("Would you like to continue?");
    await press(TAB);
    await shows(
      "Failed to send permission decision: bad gateway",
      "Would you like to continue?",
    );

    mock.permissionError = { status: 400, error: "Invalid request ID" };
    await press(TAB);
    await shows("Invalid request ID", "Ask anything");
    expect(frame()).not.toContain("Would you like to continue?");
    expect(mock.permissions).toHaveLength(2);
  });

  it("reports the subagents 'a' couldn't stop, except those that had finished", async () => {
    const running = (id: string) => ({
      id,
      name: id,
      task: "Work",
      state: BackgroundSubagentState.Running,
      toolCallId: `call_${id}`,
      startedAt: Date.now(),
      progress: "Working",
      cost: 0,
    });
    mock.state = makeSnapshot({
      subagents: [running("finished"), running("stuck")],
    });
    mock.stopErrors = {
      finished: { status: 404, error: "No running subagent finished" },
    };
    app = render(
      <AttachChat client={createServeClient(mock.url)} pollIntervalMs={20} />,
    );
    await shows("Subagents: 2 running");
    await send("/jobs");
    await shows("Background Jobs (2)");

    await press("a");
    await until(() => expect(mock.stoppedSubagents).toHaveLength(2));
    await shows("stopped");
    expect(frame()).not.toContain("Failed to stop");

    mock.state = makeSnapshot({
      subagents: [running("finished"), running("stuck")],
    });
    mock.stopErrors.stuck = { status: 500, error: "stop failed" };
    await until(() => expect(frame()).not.toContain("stopped"));
    await press("a");
    await shows("Failed to stop a subagent: stop failed");
  });

  it("posts POST /exit on /exit and leaves the TUI", async () => {
    const onExit = vi.fn();
    const client = createServeClient(mock.url);
    app = render(
      <AttachChat client={client} onExit={onExit} pollIntervalMs={20} />,
    );

    await until(() => expect(app!.lastFrame()).toContain("Serve Model X"));

    await send("/exit");

    await until(() => {
      expect(mock.exits).toBe(1);
      expect(onExit).toHaveBeenCalledOnce();
    });
  });

  it("stays attached when the server or a proxy refuses /exit", async () => {
    const onExit = vi.fn();
    mock.exitError = { status: 403, error: "Forbidden" };
    app = render(
      <AttachChat
        client={createServeClient(mock.url)}
        onExit={onExit}
        pollIntervalMs={20}
      />,
    );
    await shows("Serve Model X");

    await send("/exit");
    await shows("cn serve may still be running: Forbidden");
    expect(onExit).not.toHaveBeenCalled();

    // It still follows the server, and can try again
    mock.state = { ...mock.state, modelTitle: "Serve Model Y" };
    await shows("Serve Model Y");
    mock.exitError = undefined;
    await send("/exit");
    await until(() => expect(onExit).toHaveBeenCalledOnce());
  });

  it("leaves on /exit when the server is already gone", async () => {
    const onExit = vi.fn();
    app = render(
      <AttachChat
        client={createServeClient(mock.url)}
        onExit={onExit}
        pollIntervalMs={20}
      />,
    );
    await shows("Serve Model X");

    await mock.close();
    await shows("Disconnected");
    await send("/exit");
    await until(() => expect(onExit).toHaveBeenCalledOnce());
  });

  it("shows a disconnect when the server stops answering, and recovers", async () => {
    app = render(
      <AttachChat
        client={createServeClient(mock.url, { timeoutMs: 200 })}
        initialState={makeSnapshot()}
        pollIntervalMs={20}
      />,
    );
    await shows("Serve Model X");

    mock.hangState = true;
    await shows("Connection error", "Disconnected");

    mock.hangState = false;
    await until(() => expect(frame()).not.toContain("Disconnected"));
  });

  it.each(["/exit", "unmount"])(
    "drops the poll in flight on %s",
    async (leave) => {
      mock.hangState = true;
      app = render(
        <AttachChat
          client={createServeClient(mock.url)}
          initialState={makeSnapshot()}
          onExit={() => {}}
          pollIntervalMs={20}
        />,
      );
      await until(() => expect(mock.hungStates).toBe(1));
      expect(mock.droppedStates).toBe(0);

      if (leave === "unmount") {
        app.unmount();
      } else {
        await send(leave);
      }

      await until(() => expect(mock.droppedStates).toBe(1));
      expect(mock.hungStates).toBe(1);
    },
  );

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
