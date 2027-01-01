import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChildRun } from "../stream/runHistory.js";
import { ToolInterruptedError } from "../tools/toolInterruptedError.js";

import { configureMaxSubagents, SUBAGENT_WAITING } from "./slots.js";

// The real Subagent tool and executor; the subagents' streams are scripted
const { childStream } = vi.hoisted(() => ({ childStream: vi.fn() }));

vi.mock("../services/ServiceContainer.js", () => ({
  serviceContainer: { get: vi.fn().mockResolvedValue({}), set: vi.fn() },
}));
vi.mock("../services/index.js", () => ({
  services: {
    systemMessage: { getSubagentSystemMessage: async () => "MAIN-SYSTEM" },
    toolPermissions: { getState: () => ({ currentMode: "normal" }) },
  },
}));
vi.mock("../session.js", () => ({
  getCurrentSession: () => ({ sessionId: "parent-session" }),
  getSessionDir: () => "",
}));
vi.mock("./transcript.js", () => ({ writeSubagentTranscript: vi.fn() }));
vi.mock("./get-agents.js", () => ({
  listSubagents: () => [
    {
      definition: {
        name: "reader",
        description: "You read files.",
        prompt: "You read files.",
        readonly: false,
        disallowedTools: [],
        source: "config.yaml",
      },
      agent: { model: { name: "reader" }, llmApi: {} },
    },
  ],
}));
vi.mock("../stream/streamChatResponse.helpers.js", () => ({
  readSessionPermissions: async () => ({ policies: [] }),
}));
vi.mock("../stream/streamChatResponse.js", () => ({
  streamChatResponse: childStream,
}));

const { subagentTool } = await import("../tools/subagent.js");

/** The tasks of the subagents that started, in order */
let started: string[];
/** Ends a running subagent, by its task: with an answer, or as a failure */
let end: Record<string, (error?: Error) => void>;
let turn: AbortController;

/** A Subagent call of the turn, and what it shows while it runs */
async function call(task: string) {
  const tool = (await subagentTool())!;
  const shown: string[] = [];
  const result = tool.run(
    { description: task, prompt: task, subagent_name: "reader" },
    {
      toolCallId: task,
      parallelToolCallCount: 1,
      signal: turn.signal,
      showOutput: (output) => shown.push(output),
    },
  );
  return { result, shown };
}

const haveStarted = (...tasks: string[]) =>
  vi.waitFor(() => expect(started).toEqual(tasks));

beforeEach(() => {
  started = [];
  end = {};
  turn = new AbortController();
  childStream.mockReset();
  childStream.mockImplementation(async (...args: unknown[]) => {
    const [history, , , controller] = args as [
      { message: { content: string } }[],
      unknown,
      unknown,
      AbortController,
    ];
    const task = history[0].message.content;
    started.push(task);
    await new Promise<void>((resolve, reject) => {
      end[task] = (error) => (error ? reject(error) : resolve());
      // As the real stream: an abort ends it
      controller.signal.addEventListener("abort", () => resolve());
    });
    (args[5] as { child: ChildRun }).child.answer = `ANSWER ${task}`;
    return `ANSWER ${task}`;
  });
});

afterEach(() => {
  turn.abort();
  configureMaxSubagents();
});

describe("--max-subagents", () => {
  it("runs that many at once, and the next ones in order as they end", async () => {
    configureMaxSubagents("2");
    const [a, b, c, d] = [
      await call("a"),
      await call("b"),
      await call("c"),
      await call("d"),
    ];
    await haveStarted("a", "b");
    expect(c.shown).toEqual([SUBAGENT_WAITING]);
    expect(d.shown).toEqual([SUBAGENT_WAITING]);

    end.b();
    await haveStarted("a", "b", "c");
    // A failed one gives its slot back too
    end.a(new Error("Model not found"));
    await haveStarted("a", "b", "c", "d");

    end.c();
    end.d();
    expect(await a.result).toContain("Model not found");
    expect(await b.result).toContain("ANSWER b");
    expect(await c.result).toContain("ANSWER c");
    expect(await d.result).toContain("ANSWER d");
  });

  it("never starts one that waits when the turn is interrupted", async () => {
    configureMaxSubagents("1");
    const running = await call("running");
    const waiting = await call("waiting");
    await haveStarted("running");

    const refused = expect(waiting.result).rejects.toThrow(
      ToolInterruptedError,
    );
    turn.abort();
    await refused;
    expect(await running.result).toContain('status="interrupted"');
    expect(started).toEqual(["running"]);

    // The next turn's subagent finds the slot free
    turn = new AbortController();
    const next = await call("next");
    await haveStarted("running", "next");
    expect(next.shown).toEqual([]);
  });

  it("tells the model how many run at once, unless it is one", async () => {
    configureMaxSubagents("3");
    expect((await subagentTool())!.description).toContain(
      "up to 3 subagents run at once",
    );
    configureMaxSubagents("1");
    expect((await subagentTool())!.description).not.toContain("at once");
  });
});

describe("configureMaxSubagents", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const described = async () => (await subagentTool())!.description;

  it("takes the flag, then NEXTCLI_MAX_SUBAGENTS, then 4", async () => {
    vi.stubEnv("NEXTCLI_MAX_SUBAGENTS", "2");
    configureMaxSubagents("3");
    expect(await described()).toContain("up to 3 subagents");
    configureMaxSubagents();
    expect(await described()).toContain("up to 2 subagents");
    vi.stubEnv("NEXTCLI_MAX_SUBAGENTS", "");
    configureMaxSubagents();
    expect(await described()).toContain("up to 4 subagents");
  });

  it.each(["0", "-1", "1.5", "many"])("refuses %s", (value) => {
    expect(() => configureMaxSubagents(value)).toThrow(
      `--max-subagents must be a whole number above 0 (got ${value})`,
    );
    vi.stubEnv("NEXTCLI_MAX_SUBAGENTS", value);
    expect(() => configureMaxSubagents()).toThrow(
      `NEXTCLI_MAX_SUBAGENTS must be a whole number above 0 (got ${value})`,
    );
  });
});
