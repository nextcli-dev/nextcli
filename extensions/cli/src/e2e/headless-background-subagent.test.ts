import * as fs from "fs/promises";
import * as http from "http";
import type { AddressInfo } from "net";
import * as path from "path";

import {
  cleanupTestContext,
  createTestContext,
  runCLI,
  type CLITestContext,
} from "../test-helpers/cli-helpers.js";
import {
  cleanupMockLLMServer,
  createMockLLMConfig,
  setupMockLLMTest,
  type MockLLMServer,
} from "../test-helpers/mock-llm-server.js";

// The subagents' prompts, so the mock can tell their requests from the parent's
const TASK_B = "CHILD-TASK: read b.txt";
const TASK_C = "CHILD-TASK: read c.txt";
const PARENT_PROMPT = "Compare the files";

interface RequestBody {
  messages: { role: string; content?: unknown; tool_call_id?: string }[];
  tools?: {
    function: { name: string; parameters: { properties: object } };
  }[];
}

const text = (content: unknown) =>
  typeof content === "string" ? content : JSON.stringify(content ?? "");
const userTexts = (body: RequestBody) =>
  body.messages.filter((m) => m.role === "user").map((m) => text(m.content));
const toolResult = (body: RequestBody, id: string) =>
  text(body.messages.find((m) => m.tool_call_id === id)?.content);
const offeredTools = (body: RequestBody) =>
  (body.tools ?? []).map((t) => t.function.name);
const taskOf = (body: RequestBody) =>
  [TASK_B, TASK_C].find((task) => userTexts(body)[0].includes(task));

const chunk = (delta: object) =>
  `data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`;
const answer = (content: string) => chunk({ content });
const toolCall = (id: string, name: string, args: object, index = 0) =>
  chunk({
    tool_calls: [
      {
        index,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
const startInBackground = (id: string, prompt: string, index = 0) =>
  toolCall(
    id,
    "Subagent",
    {
      description: `Task of ${id}`,
      prompt,
      subagent_name: "reader",
      background: true,
    },
    index,
  );

/** A reply that waits until the test lets it go */
function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: resolve };
}

/** An MCP server with one tool, `lookup`, whose calls it never answers */
async function startMcpServer() {
  const called = gate();
  const methods: string[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (part) => (data += part));
    req.on("end", () => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const { id, method, params } = JSON.parse(data);
      methods.push(method);
      if (method === "tools/call") {
        called.open();
        return;
      }
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "slow", version: "1.0.0" },
            }
          : { tools: [{ name: "lookup", inputSchema: { type: "object" } }] };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    called: called.opened,
    methods,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe("E2E: background subagents in cn -p", () => {
  let context: CLITestContext;
  let mockServer: MockLLMServer;
  /** The parent's requests, in order */
  let parent: RequestBody[];
  /** Requests whose client went away before their reply */
  let dropped: RequestBody[];

  beforeEach(async () => {
    parent = [];
    dropped = [];
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    for (const name of ["a", "b", "c"]) {
      await fs.writeFile(
        path.join(context.testDir, `${name}.txt`),
        `CONTENT-OF-${name.toUpperCase()}`,
      );
    }
  });

  afterEach(async () => {
    await cleanupMockLLMServer(mockServer);
    await cleanupTestContext(context);
  });

  /**
   * Starts the mock model. A subagent's reply comes from `child`, the
   * parent's from the list, by the number of its request; the last one is
   * repeated.
   */
  async function startMockModel(
    replies: ((body: RequestBody) => string | Promise<string>)[],
    child: (body: RequestBody, task: string) => string | Promise<string>,
  ) {
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
        let data = "";
        req.on("data", (part) => (data += part));
        req.on("end", async () => {
          const body: RequestBody = JSON.parse(data);
          res.on("close", () => {
            if (!res.writableEnded) dropped.push(body);
          });
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          const task = taskOf(body);
          if (task) {
            res.write(await child(body, task));
          } else {
            parent.push(body);
            const reply = replies[Math.min(parent.length, replies.length) - 1];
            res.write(await reply(body));
          }
          const usage = { prompt_tokens: 10, completion_tokens: 20 };
          res.write(`data: ${JSON.stringify({ usage })}\n\n`);
          res.end("data: [DONE]\n\n");
        });
      },
    });
    await fs.writeFile(
      context.configPath!,
      `${createMockLLMConfig(mockServer)}  - name: reader
    model: gpt-4
    provider: openai
    apiKey: test-key
    apiBase: ${mockServer.url}
    roles:
      - subagent
    chatOptions:
      baseSystemMessage: You read files for the main agent.
`,
    );
  }

  const run = (args: string[] = [], env: Record<string, string> = {}) =>
    runCLI(context, {
      env,
      args: [
        "-p",
        "--allow",
        "Subagent",
        ...args,
        "--config",
        context.configPath!,
        PARENT_PROMPT,
      ],
      timeout: 30000,
    });

  it("goes on while the subagent runs, and answers with its report", async () => {
    const parentWentOn = gate();
    await startMockModel(
      [
        () => startInBackground("call_1", TASK_B),
        () => toolCall("call_2", "Read", { filepath: "a.txt" }),
        () => {
          // The subagent has no reply yet: the parent did this beside it
          parentWentOn.open();
          return answer("NOT-FINAL");
        },
        () => answer("PARENT-ANSWER"),
      ],
      async () => {
        await parentWentOn.opened;
        return answer("CHILD-REPORT");
      },
    );

    const result = await run();

    expect(parent).toHaveLength(4);
    expect(toolResult(parent[1], "call_1")).toContain(
      "Running in the background as subagent_1.",
    );
    expect(toolResult(parent[2], "call_2")).toContain("CONTENT-OF-A");
    // The report is the newest message of the last request, and only there
    expect(userTexts(parent[2])).toHaveLength(1);
    const report = userTexts(parent[3]).at(-1)!;
    expect(parent[3].messages.at(-1)!.role).toBe("user");
    expect(report).toContain(
      '<subagent_result name="reader" status="completed">\nCHILD-REPORT\n</subagent_result>',
    );
    expect(report).toContain("id: subagent_1\ntask: Task of call_1\n");
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.stdout).not.toContain("NOT-FINAL");
    expect(result.exitCode).toBe(0);
  }, 40000);

  it("waits for all of them and gives their reports in one message", async () => {
    const cAnswered = gate();
    await startMockModel(
      [
        () =>
          startInBackground("call_1", TASK_B, 0) +
          startInBackground("call_2", TASK_C, 1),
        () => answer("NOT-FINAL"),
        () => answer("PARENT-ANSWER"),
      ],
      async (_body, task) => {
        if (task === TASK_C) {
          cAnswered.open();
          // No text and no tool calls, asked twice: it failed
          return answer("");
        }
        await cAnswered.opened;
        return answer("REPORT-B");
      },
    );

    const result = await run();

    expect(parent).toHaveLength(3);
    const reports = userTexts(parent[2]);
    expect(reports).toHaveLength(2);
    expect(reports[1].match(/^status: .*$/gm)).toEqual([
      "status: completed",
      "status: failed",
    ]);
    expect(reports[1]).toContain("REPORT-B");
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  it("lets the subagent answer at the run's turn limit, then answers", async () => {
    let childRequests = 0;
    let lastChild: RequestBody | undefined;
    const read = (id: string, n: number) =>
      toolCall(id, "Read", { filepath: n % 2 ? "b.txt" : "c.txt" });
    await startMockModel(
      [
        () => startInBackground("call_1", TASK_B),
        // Each would read on until it is asked for its answer
        (body) =>
          offeredTools(body).length > 0
            ? read(`call_p${parent.length}`, parent.length)
            : answer("PARENT-ANSWER"),
      ],
      (body) => {
        lastChild = body;
        childRequests++;
        return offeredTools(body).length > 0
          ? read(`call_c${childRequests}`, childRequests)
          : answer("CHILD-PARTIAL");
      },
    );

    const result = await run(["--max-turns", "8"]);

    expect(parent.length + childRequests).toBe(8);
    expect(offeredTools(lastChild!)).toEqual([]);
    // The report, then the request for the final answer
    const [report, wrapUp] = userTexts(parent.at(-1)!).slice(-2);
    expect(report).toContain("CHILD-PARTIAL");
    expect(report).toContain("limit: turns");
    expect(wrapUp).toContain("--max-turns");
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(3);
  }, 40000);

  it("stops one with StopSubagent, which returns its report", async () => {
    const childAsked = gate();
    await startMockModel(
      [
        () => startInBackground("call_1", TASK_B),
        async () => {
          await childAsked.opened;
          return toolCall("call_2", "StopSubagent", { id: "subagent_1" });
        },
        () => answer("PARENT-ANSWER"),
      ],
      (body) => {
        if (body.messages.at(-1)!.role === "user") {
          return (
            answer("B-SO-FAR") +
            toolCall("call_b", "Read", { filepath: "b.txt" })
          );
        }
        childAsked.open();
        // Never answered: only stopping it ends its request
        return new Promise<string>(() => {});
      },
    );

    const result = await run();

    expect(dropped.map(taskOf)).toEqual([TASK_B]);
    expect(offeredTools(parent[0])).toContain("StopSubagent");
    // The last text it finished
    expect(toolResult(parent[2], "call_2")).toContain("\nB-SO-FAR\n");
    expect(toolResult(parent[2], "call_2")).toContain(
      "status: interrupted\nid: subagent_1\n",
    );
    // It isn't given a second time
    expect(userTexts(parent[2])).toHaveLength(1);
    expect(parent).toHaveLength(3);
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  it("stops one that waits for an MCP tool, without waiting for the tool", async () => {
    const mcp = await startMcpServer();
    try {
      await startMockModel(
        [
          () => startInBackground("call_1", TASK_B),
          async () => {
            await mcp.called;
            return toolCall("call_2", "StopSubagent", { id: "subagent_1" });
          },
          () => answer("PARENT-ANSWER"),
        ],
        () => answer("B-SO-FAR") + toolCall("call_b", "lookup", {}),
      );
      await fs.appendFile(
        context.configPath!,
        `mcpServers:
  - name: slow
    type: streamable-http
    url: ${mcp.url}
`,
      );

      const result = await run(["--allow", "lookup"]);

      expect(toolResult(parent[2], "call_2")).toContain("\nB-SO-FAR\n");
      expect(toolResult(parent[2], "call_2")).toContain("status: interrupted");
      // The server can stop working on it too
      expect(mcp.methods).toContain("notifications/cancelled");
      expect(result.stdout).toContain("PARENT-ANSWER");
      expect(result.exitCode).toBe(0);
    } finally {
      mcp.close();
    }
  }, 40000);

  it("stops them when a refused call ends the run", async () => {
    const childAsked = gate();
    await startMockModel(
      [
        () => startInBackground("call_1", TASK_B),
        async () => {
          await childAsked.opened;
          return toolCall("call_2", "Bash", {
            command: "npm install left-pad",
          });
        },
      ],
      () => {
        childAsked.open();
        return new Promise<string>(() => {});
      },
    );

    const result = await run();

    expect(parent).toHaveLength(2);
    expect(dropped.map(taskOf)).toEqual([TASK_B]);
    expect(result.exitCode).toBe(0);
    // The session says how it ended, for a run that resumes it
    const sessions = path.join(context.testDir, ".continue", "sessions");
    const files = (await fs.readdir(sessions)).filter(
      (file) => file.endsWith(".json") && file !== "sessions.json",
    );
    const session = await fs.readFile(path.join(sessions, files[0]), "utf8");
    expect(JSON.parse(session).history.at(-1).message.content).toContain(
      "status: interrupted\nid: subagent_1\n",
    );
  }, 40000);

  it("doesn't offer it when subagents run one at a time", async () => {
    await startMockModel(
      [
        () => startInBackground("call_1", TASK_B),
        () => answer("PARENT-ANSWER"),
      ],
      () => answer("CHILD-REPORT"),
    );

    await run([], { NEXTCLI_MAX_SUBAGENTS: "1" });

    const subagent = parent[0].tools!.find(
      (tool) => tool.function.name === "Subagent",
    )!;
    expect(subagent.function.parameters.properties).not.toHaveProperty(
      "background",
    );
    expect(offeredTools(parent[0])).not.toContain("StopSubagent");
    // The argument it wasn't offered is ignored: the call waits
    expect(toolResult(parent[1], "call_1")).toContain("CHILD-REPORT");
  }, 40000);
});
