import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { BaseLlmApi } from "@nextcli/openai-adapters";
import { subagentStarted } from "@nextcli/subagent";
import { render } from "ink-testing-library";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { services } from "../../services/index.js";
import {
  AgentLoopBudget,
  configureAgentLoopLimits,
  resetAgentLoopLimits,
} from "../../stream/agentLoopLimits.js";
import { messageQueue } from "../../stream/messageQueue.js";
import { requestUserPermission } from "../../stream/streamChatResponse.helpers.js";
import type {
  StreamCallbacks,
  SubagentAsk,
} from "../../stream/streamChatResponse.types.js";
import {
  dropSubagents,
  hasBackgroundSubagents,
  keepSubagentsAcrossRuns,
  onSubagentsChanged,
  resetSubagentLifetime,
  runningSubagents,
  subagentsEnded,
} from "../../subagent/background.js";
import { telemetryService } from "../../telemetry/telemetryService.js";
import { startTestSubagent } from "../../test-helpers/backgroundSubagent.js";
import type { PreprocessedToolCall } from "../../tools/types.js";
import { currentTraceChain, withTraceChain } from "../../trace/trace.js";
import { escapeEvents } from "../../util/cli.js";
import { AppRoot } from "../AppRoot.js";

// The whole screen with the real chat hook, agent loop, registry and
// permission manager. Only the model is scripted, and the subagents are
// started by the test.
const { chatServices } = vi.hoisted(() => ({
  chatServices: {} as Record<string, unknown>,
}));
vi.mock("../../hooks/useService.js", () => ({
  useServices: () => ({
    services: chatServices,
    loading: false,
    error: null,
    allReady: true,
  }),
  useService: () => ({
    value: null,
    state: "ready",
    error: null,
    reload: async () => {},
  }),
}));
vi.mock("../../stream/turnPrefix.js", () => ({
  requestTools: async () => [],
  turnPrefix: () => async () => ({ systemMessage: "SYSTEM", tools: [] }),
}));
// The turn's callbacks, which its subagents ask through
const turn = vi.hoisted(() => ({ callbacks: {} as StreamCallbacks }));
vi.mock("../hooks/useChat.stream.helpers.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../hooks/useChat.stream.helpers.js")>();
  return {
    ...original,
    createStreamCallbacks: (
      ...args: Parameters<typeof original.createStreamCallbacks>
    ) => (turn.callbacks = original.createStreamCallbacks(...args)),
  };
});
// A title takes a model call of its own
vi.mock("../../conversion/chatTitle.js", () => ({
  describeChatTitle: async () => "Title",
}));

const ENTER = "\r";
const ESCAPE = "\u001b";
const TAB = "\t";
const DOWN = "\u001b[B";
const BACKSPACE = "\u007f";

/** What each request sent, as the texts of its messages */
let requests: string[][];
/** The trace chain each request belongs to */
let traceChains: unknown[];
/** Replies that wait, by what the newest message of their request holds */
let held: Map<string, PromiseWithResolvers<void>>;
let app: ReturnType<typeof render> | undefined;

const model = {
  provider: "openai",
  name: "test",
  model: "gpt-4",
  defaultCompletionOptions: { contextLength: 100_000, maxTokens: 2048 },
};
const llmApi = {
  chatCompletionStream: async function* (
    body: { messages: { role: string; content: unknown }[] },
    signal: AbortSignal,
  ) {
    const texts = body.messages
      .filter(({ role }) => role !== "system")
      .map(({ content }) => String(content));
    requests.push(texts);
    traceChains.push(currentTraceChain());
    const reply = `Answer ${requests.length}.`;
    const newest = texts.at(-1)!;
    const gate = [...held].find(([text]) => newest.includes(text))?.[1];
    if (gate) {
      await Promise.race([
        gate.promise,
        new Promise((_, reject) =>
          signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          ),
        ),
      ]);
    }
    yield {
      choices: [{ index: 0, delta: { content: reply }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
  },
} as unknown as BaseLlmApi;

// Room for slow CI runners
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const frame = () => app!.lastFrame() ?? "";
const shows = (...texts: string[]) =>
  until(() => texts.forEach((text) => expect(frame()).toContain(text)));
/** The model answered this many requests, and the main agent is idle again */
const answered = (count: number) =>
  until(() => {
    expect(frame()).toContain(`Answer ${count}.`);
    expect(frame()).not.toContain("esc to interrupt");
    expect(frame()).toContain("Ask anything");
  });

/** Lets everything that is ready run: effects, and turns that would start */
const settled = async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** One key, once the screen that shows listens for it */
const press = async (key: string) => {
  await settled();
  app!.stdin.write(key);
};
const type = async (text: string) => {
  for (const letter of text) {
    await press(letter);
  }
};
const send = async (message: string) => {
  await type(message);
  await until(() => expect(frame()).toContain(message));
  await press(ENTER);
};
const holdAnswerTo = (message: string) => {
  const gate = Promise.withResolvers<void>();
  held.set(message, gate);
  return gate.resolve;
};
const last = <T,>(items: T[]) => items.at(-1)!;

/** A call of the turn, or of a subagent of it, that needs an approval */
const ask = (command: string, subagent?: SubagentAsk) =>
  requestUserPermission(
    { name: "Bash", arguments: { command } } as PreprocessedToolCall,
    {
      onToolPermissionRequest: (name, args, requestId, preview) =>
        turn.callbacks.onToolPermissionRequest!(
          name,
          args,
          requestId,
          preview,
          subagent,
        ),
    },
  );

beforeEach(async () => {
  requests = [];
  traceChains = [];
  held = new Map();
  Object.assign(chatServices, {
    config: { config: { name: "test", models: [model] } },
    model: { model, llmApi },
    toolPermissions: { currentMode: "normal" },
  });
  vi.spyOn(services.systemMessage, "getSystemMessage").mockResolvedValue(
    "SYSTEM",
  );
  // A message a failed test left
  while (messageQueue.getNextMessage());
  services.chatHistory.clear();
  keepSubagentsAcrossRuns();
  app = render(<AppRoot />);
  await shows("Ask anything");
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  dropSubagents();
  resetSubagentLifetime();
  resetAgentLoopLimits();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("a background subagent's report", () => {
  it("starts a turn when the main agent is idle", async () => {
    await send("Go");
    await answered(1);
    const subagent = startTestSubagent({ name: "tester", task: "Run tests" });
    await shows("Subagents: 1 running", "tester (Run tests)");

    subagent.report("ALL-PASS");
    await answered(2);

    expect(requests).toHaveLength(2);
    expect(requests[1].slice(0, 2)).toEqual(["Go", "Answer 1."]);
    expect(requests[1][2]).toContain("ALL-PASS");
    // Shown as a report, not as something the user wrote
    await shows("Report of tester (Run tests)", "Subagent completed:");
    expect(frame()).not.toContain("<subagent_result");
    expect(frame()).not.toContain("Subagents:");
    expect(hasBackgroundSubagents()).toBe(false);
  });

  it("starts a turn whose calls continue the main session's trace", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cn-wake-trace-"));
    vi.stubEnv("NEXTCLI_TRACE", "basic");
    vi.stubEnv("NEXTCLI_TRACE_DIR", dir);
    await send("Go");
    await answered(1);

    // Started inside a run, as the Subagent tool does
    const inRun = withTraceChain(
      async () => startTestSubagent(),
      () => false,
    );
    (await inRun()).report();
    await answered(2);

    expect(traceChains).toHaveLength(2);
    expect(traceChains[1]).toBe(traceChains[0]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts one turn for two that come together", async () => {
    await send("Go");
    await answered(1);
    const first = startTestSubagent({ toolCallId: "a" });
    const second = startTestSubagent({ toolCallId: "b" });

    first.report("FIRST");
    second.report("SECOND");
    await answered(2);
    await settled();

    expect(requests).toHaveLength(2);
    expect(requests[1].join()).toMatch(/FIRST[^]*SECOND/);
  });

  it("that comes as a turn ends starts one turn after it, once", async () => {
    const release = holdAnswerTo("Go");
    await send("Go");
    await until(() => expect(requests).toHaveLength(1));
    // After the turn's last call went out
    startTestSubagent().report("LATE");
    await until(() => expect(runningSubagents()).toEqual([]));
    expect(requests).toHaveLength(1);

    release();
    await answered(2);
    await settled();

    expect(requests).toHaveLength(2);
    expect(requests[1].filter((text) => text.includes("LATE"))).toHaveLength(1);
  });

  it("follows the messages the user queued, which keep the turn before them", async () => {
    const release = holdAnswerTo("Go");
    await send("Go");
    await until(() => expect(requests).toHaveLength(1));
    await send("Queued");
    startTestSubagent().report("LATE");
    await until(() => expect(runningSubagents()).toEqual([]));

    release();
    await answered(2);
    await settled();

    // One turn: the report that waited, then the user's message
    expect(requests).toHaveLength(2);
    expect(requests[1].slice(0, 2)).toEqual(["Go", "Answer 1."]);
    expect(requests[1][2]).toContain("LATE");
    expect(requests[1][3]).toBe("Queued");
  });

  it("follows a queued message also when it comes just as the turn ends", async () => {
    const release = holdAnswerTo("Go");
    await send("Go");
    await until(() => expect(requests).toHaveLength(1));
    await send("Queued");
    const subagent = startTestSubagent();
    // The turn's last step: the screen doesn't show its end yet
    vi.spyOn(telemetryService, "stopActiveTime").mockImplementationOnce(() => {
      process.nextTick(() => subagent.report("LATE"));
    });

    release();
    await answered(2);
    await settled();

    expect(requests).toHaveLength(2);
    expect(requests[1].at(-2)).toContain("LATE");
    expect(requests[1].at(-1)).toBe("Queued");
  });

  it("takes a message sent during its turn as the next one", async () => {
    await send("Go");
    await answered(1);
    const release = holdAnswerTo("REPORT");
    startTestSubagent().report();
    await until(() => expect(requests).toHaveLength(2));

    await send("Meanwhile");
    release();
    await answered(3);

    expect(requests[2].at(-2)).toBe("Answer 2.");
    expect(requests[2].at(-1)).toBe("Meanwhile");
  });

  it("keeps a message sent at the moment its turn starts for after it", async () => {
    await send("Go");
    await answered(1);
    const release = holdAnswerTo("REPORT");
    const subagent = startTestSubagent();
    await type("Same time");
    await shows("Same time");
    await settled();

    // The screen still shows an idle agent when Enter arrives
    const ended = subagentsEnded();
    subagent.report();
    await ended;
    app!.stdin.write(ENTER);
    await until(() => expect(requests).toHaveLength(2));
    await settled();
    expect(requests).toHaveLength(2);
    release();
    await answered(3);

    expect(last(requests).slice(-2)).toEqual(["Answer 2.", "Same time"]);
  });

  it("keeps a message for after it also when it follows another report's turn", async () => {
    await send("Go");
    await answered(1);
    const releaseFirst = holdAnswerTo("FIRST");
    const releaseSecond = holdAnswerTo("SECOND");
    const first = startTestSubagent({ toolCallId: "a" });
    const second = startTestSubagent({ toolCallId: "b" });
    first.report("FIRST");
    await until(() => expect(requests).toHaveLength(2));
    // Runs after that turn without a model call, so the agent looks idle
    await send("/help");
    second.report("SECOND");
    await until(() => expect(runningSubagents()).toEqual([]));
    await type("Same time");
    await shows("Same time");
    await settled();

    // The second report is taken: its turn starts, and the screen doesn't
    // show it yet
    const stopListening = onSubagentsChanged(() => {
      stopListening();
      process.nextTick(() => app!.stdin.write(ENTER));
    });
    releaseFirst();
    await until(() => expect(requests).toHaveLength(3));
    await settled();
    expect(requests).toHaveLength(3);
    releaseSecond();
    await answered(4);

    expect(last(requests).slice(-2)).toEqual(["Answer 3.", "Same time"]);
  });

  it("counts against the limits of the message that started the subagent", async () => {
    configureAgentLoopLimits({ maxTurns: "3" });
    const budget = new AgentLoopBudget();
    budget.nextTurn();
    budget.nextTurn();
    const { report } = startTestSubagent({ budget });

    report();
    await until(() => expect(requests).toHaveLength(1));
    // The third call is the run's last one, so it is asked for an answer
    expect(last(requests[0])).toContain("limit of 3 model calls");

    // With no call left, a later report waits for the next message
    await until(() => expect(frame()).not.toContain("esc to interrupt"));
    startTestSubagent({ budget }).report("TOO-LATE");
    await shows("the main agent reads it next");
    expect(requests).toHaveLength(1);
    await send("Next");
    await until(() => expect(requests).toHaveLength(2));
    expect(requests[1].join()).toContain("TOO-LATE");
  });

  it.each([
    {
      flag: "--max-session-tokens",
      limit: { maxSessionTokens: "10000" },
      used: { tokens: 9_500, cost: 0 },
    },
    {
      flag: "--max-cost",
      limit: { maxCost: "1" },
      used: { tokens: 0, cost: 0.95 },
    },
  ])(
    "counts what that message's run used against $flag",
    async ({ flag, limit, used }) => {
      configureAgentLoopLimits(limit);
      const budget = new AgentLoopBudget();
      await budget.measure(async (record) => record(used));

      startTestSubagent({ budget }).report();

      await until(() => expect(requests).toHaveLength(1));
      // What is left covers one more call, so it is asked for an answer
      expect(last(requests[0])).toContain(flag);
    },
  );

  it("waits near a limit for the run's other subagents, which keep their calls", async () => {
    configureAgentLoopLimits({ maxTurns: "3" });
    const budget = new AgentLoopBudget();
    budget.nextTurn();
    const second = startTestSubagent({ toolCallId: "b", budget });
    const secondRun = new AgentLoopBudget(undefined, true, {
      parentBudget: budget,
    });

    // Of the two calls left, one is for the second's answer
    startTestSubagent({ toolCallId: "a", budget }).report("FIRST");
    await shows("Report of reader", "FIRST", "Subagents: 1 running");
    await settled();
    expect(requests).toEqual([]);

    secondRun.end();
    second.report("SECOND");
    await until(() => expect(requests).toHaveLength(1));
    expect(requests[0].join()).toMatch(/FIRST[^]*SECOND/);
  });
});

describe("the panel", () => {
  it("puts the ones that ask first, and counts the rest past four", async () => {
    await send("Go");
    await answered(1);
    for (const task of ["One", "Two", "Three", "Four", "Five"]) {
      startTestSubagent({ name: "tester", task, toolCallId: task }).show(
        `● Read(${task}.txt) ✓\n● Search(${task})`,
      );
    }
    await shows("Subagents: 5 running", "tester (Four) Search(Four)");
    await shows("+1 more in /jobs");
    expect(frame()).not.toContain("tester (Five)");

    await type("x");
    void ask("npm test", {
      name: "tester",
      toolCallId: "Five",
      background: true,
    });
    await shows("1 needs approval", "! tester (Five) asks: Bash(npm test)");
    expect(frame()).not.toContain("tester (Four)");
  });
});

describe("the user stops", () => {
  it("the turn: its background subagents go on, and wait for the next message", async () => {
    holdAnswerTo("Go");
    await send("Go");
    await until(() => expect(requests).toHaveLength(1));
    const first = startTestSubagent({ task: "First" });
    startTestSubagent({ task: "Second" });

    await press(ESCAPE);
    await shows("Interrupted by user", "Subagents: 2 running");
    first.report();
    await shows("Subagents: 1 running, 1 ended");
    await settled();
    expect(requests).toHaveLength(1);

    await send("Go on");
    await until(() => expect(requests).toHaveLength(2));
    expect(requests[1].at(-2)).toContain("REPORT");
    expect(requests[1].at(-1)).toBe("Go on");
  });

  it("a subagent in /jobs, also during a turn, and it doesn't start one", async () => {
    await send("Go");
    await answered(1);
    const release = holdAnswerTo("Slow");
    await send("Slow");
    await until(() => expect(requests).toHaveLength(2));
    startTestSubagent({ name: "tester", task: "Run tests" });

    await send("/jobs");
    await shows("Background Jobs (1)", "running", "tester (Run tests)");
    await press(ENTER);
    await shows("Subagent tester", "x to stop it");
    await press("x");
    await shows("Status: stopped");
    await press(ESCAPE);
    await shows("a to stop all subagents");
    await press(ESCAPE);
    release();
    await answered(2);
    await settled();

    expect(requests).toHaveLength(2);
    await shows("Subagents: 1 ended", "Stopped");
  });

  it("every subagent at once in /jobs", async () => {
    startTestSubagent({ task: "First" });
    startTestSubagent({ task: "Second" });

    await send("/jobs");
    await shows("Background Jobs (2)");
    await press("a");

    await until(() => expect(runningSubagents()).toEqual([]));
    await settled();
    expect(requests).toEqual([]);
  });
});

describe("an approval a background subagent asks for", () => {
  const PROMPT = "Would you like to continue?";
  const tester = {
    name: "tester",
    toolCallId: "call_1",
    task: "Run tests",
    background: true,
  };

  beforeEach(async () => {
    await send("Go");
    await answered(1);
    startTestSubagent({ name: "tester", task: "Run tests" });
  });

  it("waits in the panel while the user types, and takes none of the keys", async () => {
    await type("yes");
    const answer = ask("npm test", tester);
    await shows("1 needs approval", "asks: Bash(npm test)", "yes");
    expect(frame()).not.toContain(PROMPT);

    await type("!");
    await press(ENTER);
    // The message is sent, and the prompt has the keys now
    await until(() => expect(last(requests).at(-1)).toBe("yes!"));
    await shows("Subagent tester (Run tests) asks:", PROMPT);
    await press(TAB);

    expect(await answer).toMatchObject({ approved: true });
    await shows("Ask anything");
  });

  it("gives text typed at it to the input, and never takes it as an answer", async () => {
    const answer = ask("npm test", tester);
    await shows(PROMPT);

    await press("y");
    await shows("asks: Bash(npm test)", "● y");
    expect(frame()).not.toContain(PROMPT);
    await type("es");
    await shows("● yes");

    // With an empty input it is asked again
    for (let i = 0; i < 3; i++) await press(BACKSPACE);
    await shows(PROMPT);
    await press(ESCAPE);
    expect(await answer).toMatchObject({ approved: false });
  });

  it("refuses only that call with Escape: the main agent's turn goes on", async () => {
    const release = holdAnswerTo("Slow");
    await send("Slow");
    await until(() => expect(requests).toHaveLength(2));
    const answer = ask("npm test", tester);
    await shows(PROMPT, "No, and let the subagent go on without it");

    await press(ESCAPE);

    expect(await answer).toMatchObject({ approved: false });
    await shows("esc to interrupt");
    release();
    await answered(2);
    expect(frame()).not.toContain("Interrupted by user");
  });

  it("stays on screen when the main agent asks for one, or asks a question", async () => {
    const release = holdAnswerTo("Slow");
    await send("Slow");
    await until(() => expect(requests).toHaveLength(2));
    const first = ask("npm test", tester);
    await shows("Subagent tester (Run tests) asks:");

    const second = ask("npm run build");
    const question = services.quiz.askQuestions({
      questions: [
        {
          question: "Which port?",
          options: [{ label: "3000" }, { label: "8080" }],
        },
      ],
    } as never);
    await shows("asks (1 of 2):", "Bash(npm test)");
    expect(frame()).not.toContain("Which port?");
    await press(TAB);
    expect(await first).toMatchObject({ approved: true });

    // Then the question, which the next request doesn't replace either
    await shows("Which port?");
    expect(frame()).not.toContain(PROMPT);
    await press(ENTER);
    await question;
    await shows("Bash(npm run build)", PROMPT);
    await press("y");
    expect(await second).toMatchObject({ approved: true });
    release();
  });
});

describe("leaving the conversation that started a subagent", () => {
  it("/clear stops it, and its report goes nowhere", async () => {
    await send("Go");
    await answered(1);
    const { controller } = startTestSubagent();

    await send("/clear");
    await shows("Chat history cleared");

    expect(controller.signal.aborted).toBe(true);
    await settled();
    expect(hasBackgroundSubagents()).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it("editing the message before its call stops it, and no other", async () => {
    await send("Go");
    await answered(1);
    await send("Delegate");
    await answered(2);
    // The step with its call, as the loop stores it
    services.chatHistory.addAssistantMessage("", [
      { id: "removed", name: "Subagent", arguments: "{}" },
    ]);
    const removed = startTestSubagent({ toolCallId: "removed" });
    const kept = startTestSubagent({ toolCallId: "kept" });

    // Ink holds an Escape back for a moment, as the start of a longer key
    const escaped = once(escapeEvents, "user-escape");
    await press(ESCAPE);
    await escaped;
    await press(ESCAPE);
    await shows("Enter to edit");
    await press(ENTER);
    await press(ENTER);
    await until(() => expect(requests).toHaveLength(3));

    expect(removed.controller.signal.aborted).toBe(true);
    expect(kept.controller.signal.aborted).toBe(false);
  });
});

describe("a screen that changes the conversation", () => {
  it("keeps a report until it is closed", async () => {
    await send("Go");
    await answered(1);
    const escaped = once(escapeEvents, "user-escape");
    await press(ESCAPE);
    await escaped;
    await press(ESCAPE);
    await shows("Enter to edit");

    startTestSubagent().report();
    await until(() => expect(runningSubagents()).toEqual([]));
    await settled();
    expect(requests).toHaveLength(1);

    await press(ESCAPE);
    await answered(2);
    expect(last(requests).at(-1)).toContain("REPORT");
  });
});

describe("/undo and /redo", () => {
  it.each(["/undo", "/redo"])("%s waits for the subagents", async (command) => {
    startTestSubagent();

    await send(command);

    await shows(
      "A background subagent is still running and may change files",
      `then ${command}.`,
    );
  });

  describe("with a report nobody read", () => {
    let base: string;
    let written: string;
    let subagent: ReturnType<typeof startTestSubagent>;
    let releaseTurn: () => void;

    beforeEach(async () => {
      // .native expands Windows short names (RUNNER~1) like the snapshots do
      base = realpathSync.native(
        mkdtempSync(path.join(tmpdir(), "cn-undo-report-")),
      );
      const root = path.join(base, "repo");
      written = path.join(root, "written.txt");
      execFileSync("git", ["init", "-q", root]);
      await services.snapshot.initialize({
        enabled: true,
        cwd: root,
        storeRoot: path.join(base, "store"),
      });
      await services.snapshot.settled();

      releaseTurn = holdAnswerTo("Go");
      await send("Go");
      await until(() => expect(requests).toHaveLength(1));
      subagent = startTestSubagent({ toolCallId: "call_1" });
    });
    afterEach(async () => {
      await services.snapshot.initialize({ enabled: false });
      rmSync(base, { recursive: true, force: true });
    });

    const restoreCodeOnly = async () => {
      // What the subagent wrote last is among the files
      await shows("Restore code only", "written.txt");
      await press(DOWN);
      await press(ENTER);
      await shows("deleted 1 file", "1 unread subagent report was dropped");
      expect(existsSync(written)).toBe(false);
    };

    it("drops it, and tells the model that it won't come", async () => {
      await press(ESCAPE);
      await shows("Interrupted by user");
      // The step with its call, as the loop stores it
      services.chatHistory.addAssistantMessage("", [
        {
          id: "call_1",
          name: "Subagent",
          arguments: { subagent_name: "reader", description: "Read" },
        },
      ]);
      services.chatHistory.addToolResult(
        "call_1",
        subagentStarted({ id: subagent.id, name: "reader", task: "Read" }),
      );
      await type("/undo");
      await shows("/undo");

      writeFileSync(written, "by the subagent");
      subagent.report("WROTE-IT");
      await press(ENTER);
      await restoreCodeOnly();

      await send("Next");
      await until(() => expect(requests).toHaveLength(2));
      expect(requests[1].join()).not.toContain("WROTE-IT");
      expect(requests[1].at(-2)).toContain(`- ${subagent.id} (reader): Read`);
      expect(requests[1].at(-1)).toBe("Next");
    });

    it("starts no turn for it while a queued /undo is open", async () => {
      await send("/undo");
      subagent.report();
      await until(() => expect(runningSubagents()).toEqual([]));
      releaseTurn();
      await shows("Undo turn from: Go");
      await settled();
      expect(requests).toHaveLength(1);

      await press(ESCAPE);
      await answered(2);
      expect(last(requests).at(-1)).toContain("REPORT");
    });

    it("starts no turn for it while the files are put back", async () => {
      releaseTurn();
      await answered(1);
      const escaped = once(escapeEvents, "user-escape");
      await press(ESCAPE);
      await escaped;
      await press(ESCAPE);
      await shows("Enter to edit");

      writeFileSync(written, "by the subagent");
      subagent.report();
      await until(() => expect(runningSubagents()).toEqual([]));
      await press("r");
      await restoreCodeOnly();

      await settled();
      expect(requests).toHaveLength(1);
    });
  });
});
