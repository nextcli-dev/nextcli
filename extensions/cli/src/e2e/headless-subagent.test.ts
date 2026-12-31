import * as fs from "fs/promises";
import * as http from "http";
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
const CHILD_TASK = "CHILD-TASK: read b.txt";
const CHILD_TASK_C = "CHILD-TASK: read c.txt";
const PARENT_PROMPT = "Compare the files";
const CHILD_SYSTEM_MESSAGE = "You read files for the main agent.";

interface RequestMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
}

interface RequestBody {
  messages: RequestMessage[];
  tools?: { function: { name: string } }[];
  max_tokens?: number;
}

interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
}

const offeredTools = (body: RequestBody) =>
  (body.tools ?? []).map((t) => t.function.name);

// An edit of one line, with whichever edit tool the model is offered
function editChunk(
  id: string,
  body: RequestBody,
  edit: { file_path: string; old_string: string; new_string: string },
  index = 0,
): string {
  const { file_path, ...replacement } = edit;
  return offeredTools(body).includes("MultiEdit")
    ? toolCallChunk(id, "MultiEdit", { file_path, edits: [replacement] }, index)
    : toolCallChunk(id, "Edit", edit, index);
}

const text = (content: unknown) =>
  typeof content === "string" ? content : JSON.stringify(content ?? "");

const toolMessages = (body: RequestBody) =>
  body.messages.filter((m) => m.role === "tool");

const firstUserText = (body: RequestBody) =>
  text(body.messages.find((m) => m.role === "user")?.content);

function toolCallChunk(
  id: string,
  name: string,
  args: object,
  index = 0,
): string {
  const delta = {
    tool_calls: [
      {
        index,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
  return `data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`;
}

function contentChunk(content: string): string {
  return `data: ${JSON.stringify({
    choices: [{ delta: { content }, finish_reason: "stop", index: 0 }],
  })}\n\n`;
}

// A response that says something, then calls a tool
function textAndToolCallChunk(
  content: string,
  id: string,
  name: string,
  args: object,
): string {
  const delta = {
    content,
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
  return `data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`;
}

const systemText = (body: RequestBody) =>
  text(body.messages.find((m) => m.role === "system")?.content);

const lastUserText = (body: RequestBody) =>
  text(body.messages.filter((m) => m.role === "user").at(-1)?.content);

const subagentArgs = (prompt: string) => ({
  description: "Read a file",
  prompt,
  subagent_name: "reader",
});

/** The task a request is about: a subagent's, or undefined for the parent */
const taskOf = (body: RequestBody) =>
  [CHILD_TASK, CHILD_TASK_C].find((task) => firstUserText(body).includes(task));

/** Holds the replies that wait for it until `count` of them do */
function meetingOf(count: number) {
  let missing = count;
  const { promise, resolve } = Promise.withResolvers<void>();
  return () => {
    if (--missing === 0) resolve();
    return promise;
  };
}

// Starts the mock model; respond() returns the stream chunks for a request,
// usage() what the request used. modelFields go into both models' config.
async function startMockModel(
  context: CLITestContext,
  respond: (body: RequestBody) => string | Promise<string>,
  options: { usage?: (body: RequestBody) => Usage; modelFields?: string } = {},
): Promise<MockLLMServer> {
  const { usage = () => ({ prompt_tokens: 10, completion_tokens: 20 }) } =
    options;
  const modelFields = options.modelFields ?? "";
  const server = await setupMockLLMTest(context, {
    customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", async () => {
        if (req.method !== "POST" || req.url !== "/chat/completions") {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const request = JSON.parse(body);
        res.write(await respond(request));
        res.write(`data: ${JSON.stringify({ usage: usage(request) })}\n\n`);
        res.write(`data: [DONE]\n\n`);
        res.end();
      });
    },
  });

  // A subagent model next to the chat model, on the same mock server
  await fs.writeFile(
    context.configPath!,
    `${createMockLLMConfig(server).replace(
      "      - chat\n",
      `      - chat\n${modelFields}`,
    )}  - name: reader
    model: gpt-4
    provider: openai
    apiKey: test-key
    apiBase: ${server.url}
    roles:
      - subagent
    chatOptions:
      baseSystemMessage: ${CHILD_SYSTEM_MESSAGE}
${modelFields}`,
  );
  return server;
}

const runWithSubagents = (context: CLITestContext, ...extraArgs: string[]) =>
  runWithEnv(context, {}, ...extraArgs);

const runWithEnv = (
  context: CLITestContext,
  env: Record<string, string>,
  ...extraArgs: string[]
) =>
  runCLI(context, {
    env,
    args: [
      "-p",
      "--allow",
      "Subagent",
      ...extraArgs,
      "--config",
      context.configPath!,
      PARENT_PROMPT,
    ],
    timeout: 30000,
  });

describe("E2E: headless subagent", () => {
  let context: CLITestContext;
  let mockServer: MockLLMServer;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    await fs.writeFile(path.join(context.testDir, "a.txt"), "CONTENT-OF-A");
    await fs.writeFile(path.join(context.testDir, "b.txt"), "CONTENT-OF-B");
    await fs.writeFile(path.join(context.testDir, "c.txt"), "CONTENT-OF-C");
  });

  afterEach(async () => {
    if (mockServer) {
      await cleanupMockLLMServer(mockServer);
    }
    await cleanupTestContext(context);
  });

  // The child's Read reuses the id of the parent's earlier Read on purpose
  // (#12626: some providers number calls per response)
  it("gives the subagent its tool results and leaves the parent's alone", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return childBodies.length === 1
          ? toolCallChunk("call_1", "Read", { filepath: "b.txt" })
          : contentChunk("CHILD-ANSWER");
      }
      parentBodies.push(body);
      if (parentBodies.length === 1) {
        return toolCallChunk("call_1", "Read", { filepath: "a.txt" });
      }
      if (parentBodies.length === 2) {
        return toolCallChunk("call_2", "Subagent", subagentArgs(CHILD_TASK));
      }
      return contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context);

    // The child saw what it read, not "Tool cancelled"
    expect(childBodies).toHaveLength(2);
    const childResults = toolMessages(childBodies[1]);
    expect(childResults).toHaveLength(1);
    expect(text(childResults[0].content)).toContain("CONTENT-OF-B");

    // The parent's earlier result is still its own, and it got the child's answer
    expect(parentBodies).toHaveLength(3);
    const parentResults = toolMessages(parentBodies[2]);
    expect(parentResults.map((m) => m.tool_call_id)).toEqual([
      "call_1",
      "call_2",
    ]);
    expect(text(parentResults[0].content)).toContain("CONTENT-OF-A");
    expect(text(parentResults[0].content)).not.toContain("CONTENT-OF-B");
    expect(text(parentResults[1].content)).toContain("CHILD-ANSWER");

    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  // --auto allows every tool; the agent file lists only Read
  it("runs a project agent file's subagent with only the tools it lists", async () => {
    await fs.mkdir(path.join(context.testDir, ".claude", "agents"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(context.testDir, ".claude", "agents", "scout.md"),
      "---\ndescription: Reads one file\ntools: Read\n---\nSCOUT-PROMPT\n",
    );
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return childBodies.length === 1
          ? toolCallChunk("call_1", "Read", { filepath: "b.txt" })
          : contentChunk("CHILD-ANSWER");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", {
            ...subagentArgs(CHILD_TASK),
            subagent_name: "scout",
          })
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context, "--auto");

    // Listed beside config.yaml's subagent
    const listing = (
      parentBodies[0].tools as { function: { description?: string } }[]
    ).find((tool) => tool.function.description?.includes("subagents:"));
    expect(listing?.function.description).toContain("  - reader: ");
    expect(listing?.function.description).toContain(
      "  - scout: Reads one file",
    );

    expect(childBodies).toHaveLength(2);
    expect(offeredTools(childBodies[0])).toEqual(["Read"]);
    expect(systemText(childBodies[0])).toContain("SCOUT-PROMPT");
    expect(text(toolMessages(childBodies[1])[0].content)).toContain(
      "CONTENT-OF-B",
    );
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  // Subagent is closed in cn -p by default, so the run neither offers it nor
  // reads the agent files; `model: sonnet` isn't in the config, which warns
  it("reads no agent file in a cn -p run that doesn't allow Subagent", async () => {
    await fs.mkdir(path.join(context.testDir, ".claude", "agents"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(context.testDir, ".claude", "agents", "scout.md"),
      "---\ndescription: Reads one file\nmodel: sonnet\n---\nSCOUT-PROMPT\n",
    );
    const bodies: RequestBody[] = [];
    mockServer = await startMockModel(context, (body) => {
      bodies.push(body);
      return contentChunk("PARENT-ANSWER");
    });
    const warning = "model sonnet isn't a model in your config";

    const closed = await runCLI(context, {
      args: ["-p", "--config", context.configPath!, PARENT_PROMPT],
      timeout: 30000,
    });

    expect(closed.exitCode).toBe(0);
    expect(offeredTools(bodies[0])).not.toContain("Subagent");
    expect(closed.stderr).not.toContain(warning);

    const allowed = await runWithSubagents(context);

    expect(allowed.exitCode).toBe(0);
    expect(offeredTools(bodies[1])).toContain("Subagent");
    expect(allowed.stderr).toContain(warning);
  }, 60000);

  // --allow Write puts an allow in the parent's rules, which the subagent
  // runs under, so only the readonly ceiling keeps the write out
  it("keeps a --readonly run's subagent from writing, whatever the flags allow", async () => {
    const childBodies: RequestBody[] = [];
    let parentCalls = 0;

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return childBodies.length === 1
          ? toolCallChunk("call_w", "Write", {
              filepath: "new.txt",
              content: "WRITTEN",
            })
          : contentChunk("CHILD-ANSWER");
      }
      parentCalls++;
      return parentCalls === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(
      context,
      "--readonly",
      "--allow",
      "Write",
    );

    expect(childBodies).toHaveLength(2);
    expect(offeredTools(childBodies[0])).not.toContain("Write");
    expect(text(toolMessages(childBodies[1])[0].content)).toContain(
      "Blocked by security policy",
    );
    await expect(
      fs.access(path.join(context.testDir, "new.txt")),
    ).rejects.toThrow();
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  // Run side by side, the second child got the parent's conversation, and the
  // parent's last request lost both answers
  it("runs two subagents from one response at the same time", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: Record<string, RequestBody[]> = { b: [], c: [] };
    // Neither gets its first reply before both have asked
    const bothAsked = meetingOf(2);

    mockServer = await startMockModel(context, async (body) => {
      const task = firstUserText(body);
      const child = task.includes(CHILD_TASK)
        ? "b"
        : task.includes(CHILD_TASK_C)
          ? "c"
          : undefined;
      if (child) {
        const bodies = childBodies[child];
        bodies.push(body);
        if (bodies.length === 1) await bothAsked();
        return bodies.length === 1
          ? toolCallChunk(`call_${child}`, "Read", { filepath: `${child}.txt` })
          : contentChunk(`ANSWER-${child.toUpperCase()}`);
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK), 0) +
            toolCallChunk("call_2", "Subagent", subagentArgs(CHILD_TASK_C), 1)
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context);

    // Each child worked on its own conversation with its own prompt
    for (const [child, task] of [
      ["b", CHILD_TASK],
      ["c", CHILD_TASK_C],
    ]) {
      const bodies = childBodies[child];
      expect(bodies).toHaveLength(2);
      const users = bodies[1].messages.filter((m) => m.role === "user");
      expect(users.map((m) => text(m.content))).toEqual([task]);
      expect(text(bodies[1].messages[0].content)).toContain(
        CHILD_SYSTEM_MESSAGE,
      );
      const results = toolMessages(bodies[1]);
      expect(results).toHaveLength(1);
      expect(text(results[0].content)).toContain(
        `CONTENT-OF-${child.toUpperCase()}`,
      );
    }

    // The parent got both answers, under its own system prompt
    expect(parentBodies).toHaveLength(2);
    const last = parentBodies[1];
    expect(text(last.messages[0].content)).not.toContain(CHILD_SYSTEM_MESSAGE);
    const parentResults = toolMessages(last);
    expect(parentResults.map((m) => m.tool_call_id)).toEqual([
      "call_1",
      "call_2",
    ]);
    expect(text(parentResults[0].content)).toContain("ANSWER-B");
    expect(text(parentResults[1].content)).toContain("ANSWER-C");

    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  it("runs them one after the other with NEXTCLI_MAX_SUBAGENTS=1", async () => {
    const events: string[] = [];
    const childRequests: Record<string, number> = {};
    const descriptions: string[] = [];

    mockServer = await startMockModel(context, (body) => {
      const task = taskOf(body);
      if (task) {
        childRequests[task] = (childRequests[task] ?? 0) + 1;
        if (childRequests[task] === 1) {
          events.push(`start ${task}`);
          return toolCallChunk("call_r", "Read", { filepath: "a.txt" });
        }
        events.push(`end ${task}`);
        return contentChunk("CHILD-ANSWER");
      }
      descriptions.push(JSON.stringify(body.tools));
      return toolMessages(body).length === 0
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK), 0) +
            toolCallChunk("call_2", "Subagent", subagentArgs(CHILD_TASK_C), 1)
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithEnv(context, { NEXTCLI_MAX_SUBAGENTS: "1" });

    expect(events).toEqual([
      `start ${CHILD_TASK}`,
      `end ${CHILD_TASK}`,
      `start ${CHILD_TASK_C}`,
      `end ${CHILD_TASK_C}`,
    ]);
    expect(descriptions[0]).not.toContain("at the same time");
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  it("refuses a --max-subagents that isn't a whole number", async () => {
    mockServer = await startMockModel(context, () => contentChunk("ANSWER"));

    const result = await runWithSubagents(context, "--max-subagents", "0.5");

    expect(result.stderr).toContain(
      "--max-subagents must be a whole number above 0 (got 0.5)",
    );
    expect(result.exitCode).toBe(1);
  }, 40000);

  // An edit computes the new file content when it is preprocessed. Done before
  // both subagents ran, the parent's edit would have the old content.
  it("keeps a subagent's edit when the parent edits the same file after two of them", async () => {
    const notes = path.join(context.testDir, "notes.txt");
    await fs.writeFile(notes, "LINE-1\nLINE-2\n");
    let parentRequests = 0;
    let childRequests = 0;
    const otherAnswered = Promise.withResolvers<void>();

    mockServer = await startMockModel(context, async (body) => {
      const task = taskOf(body);
      if (task === CHILD_TASK_C) {
        otherAnswered.resolve();
        return contentChunk("OTHER-ANSWER");
      }
      if (task === CHILD_TASK) {
        childRequests++;
        // It edits once the other one is done
        await otherAnswered.promise;
        return childRequests === 1
          ? editChunk("call_c", body, {
              file_path: notes,
              old_string: "LINE-1",
              new_string: "CHILD-1",
            })
          : contentChunk("CHILD-ANSWER");
      }
      parentRequests++;
      if (parentRequests === 1) {
        // Edit needs a Read of the file first
        return toolCallChunk("call_1", "Read", { filepath: "notes.txt" });
      }
      return parentRequests === 2
        ? toolCallChunk("call_2", "Subagent", subagentArgs(CHILD_TASK), 0) +
            toolCallChunk("call_3", "Subagent", subagentArgs(CHILD_TASK_C), 1) +
            editChunk(
              "call_4",
              body,
              {
                file_path: notes,
                old_string: "LINE-2",
                new_string: "PARENT-2",
              },
              2,
            )
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(
      context,
      "--allow",
      "Edit",
      "--allow",
      "MultiEdit",
    );

    expect(await fs.readFile(notes, "utf-8")).toBe("CHILD-1\nPARENT-2\n");
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  // Exit ends the whole process, so a subagent that gives up must not reach it
  it("keeps a subagent's Exit from ending the run", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return childBodies.length === 1
          ? toolCallChunk("call_c", "Exit", {})
          : contentChunk("CHILD-GAVE-UP");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context);

    expect(offeredTools(parentBodies[0])).toContain("Exit");
    expect(offeredTools(childBodies[0])).not.toContain("Exit");
    // The parent went on with the subagent's result and answered
    expect(parentBodies).toHaveLength(2);
    expect(toolMessages(parentBodies[1]).map((m) => m.tool_call_id)).toEqual([
      "call_1",
    ]);
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  // Nobody can approve a call in -p. A refused call is in the child's
  // history, and the child goes on to answer instead of stopping there.
  it("hands a subagent its refused call and lets it go on", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return childBodies.length === 1
          ? toolCallChunk("call_c", "Bash", {
              command: "curl https://example.com",
            })
          : contentChunk("CHILD-ANSWER");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context);

    expect(childBodies).toHaveLength(2);
    const refusal = toolMessages(childBodies[1]);
    expect(refusal).toHaveLength(1);
    expect(text(refusal[0].content)).toContain(
      "isn't allowed in an unattended run",
    );
    expect(text(toolMessages(parentBodies[1])[0].content)).toContain(
      "CHILD-ANSWER",
    );
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  // A subagent's calls count with the run's: it stops one call early, so
  // the last call --max-turns allows is the parent's answer
  it("ends the subagent at the run's turn limit and leaves the parent its answer", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return offeredTools(body).includes("Read")
          ? toolCallChunk(`call_c${childBodies.length}`, "Read", {
              filepath: childBodies.length === 1 ? "b.txt" : "c.txt",
            })
          : contentChunk("CHILD-PARTIAL");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context, "--max-turns", "5");

    // Calls 2 to 4 are the child's; call 4, its last, offers no tools
    expect(childBodies).toHaveLength(3);
    expect(offeredTools(childBodies[2])).toEqual([]);
    // Call 5 is the parent's answer, with the child's partial result
    expect(parentBodies).toHaveLength(2);
    const [subagentResult] = toolMessages(parentBodies[1]);
    expect(text(subagentResult.content)).toContain("CHILD-PARTIAL");
    expect(text(subagentResult.content)).toContain("status: limit");
    expect(text(subagentResult.content)).toContain("limit: turns");
    expect(result.stdout).toContain("PARENT-ANSWER");
    // The parent's own last call was at the limit
    expect(result.exitCode).toBe(3);
  }, 40000);

  it("gets an answer from both subagents at the run's turn limit", async () => {
    const parentBodies: RequestBody[] = [];
    const lastTools: Record<string, string[]> = {};
    let requests = 0;
    const bothAsked = meetingOf(2);

    mockServer = await startMockModel(context, async (body) => {
      requests++;
      const task = taskOf(body);
      if (task) {
        if (!lastTools[task]) {
          lastTools[task] = offeredTools(body);
          await bothAsked();
        }
        lastTools[task] = offeredTools(body);
        // Each would read on until it is asked for its answer
        return lastTools[task].includes("Read")
          ? toolCallChunk(`call_${requests}`, "Read", {
              filepath: requests % 2 ? "b.txt" : "c.txt",
            })
          : contentChunk("CHILD-PARTIAL");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK), 0) +
            toolCallChunk("call_2", "Subagent", subagentArgs(CHILD_TASK_C), 1)
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context, "--max-turns", "8");

    // Calls 6 and 7 are their answers, and call 8 is the parent's
    expect(requests).toBe(8);
    expect(lastTools).toEqual({ [CHILD_TASK]: [], [CHILD_TASK_C]: [] });
    const results = toolMessages(parentBodies[1]);
    expect(results).toHaveLength(2);
    for (const { content } of results) {
      expect(text(content)).toContain("CHILD-PARTIAL");
      expect(text(content)).toContain("limit: turns");
    }
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(3);
  }, 40000);

  // Each call costs about $0.01 ($1 per million tokens, 9,900 output tokens
  // unless max_tokens is lower). The child keeps the parent's answer in its
  // reserve, so it wraps up while the parent can still pay for one.
  it("keeps the run under --max-cost and the parent's answer paid for", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];
    let spent = 0;

    mockServer = await startMockModel(
      context,
      (body) => {
        if (firstUserText(body).includes(CHILD_TASK)) {
          childBodies.push(body);
          return offeredTools(body).includes("Read")
            ? toolCallChunk(`call_c${childBodies.length}`, "Read", {
                filepath: childBodies.length % 2 ? "b.txt" : "c.txt",
              })
            : contentChunk("CHILD-PARTIAL");
        }
        parentBodies.push(body);
        return parentBodies.length === 1
          ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
          : contentChunk("PARENT-ANSWER");
      },
      {
        usage: (body) => {
          const completion = Math.min(9_900, body.max_tokens ?? Infinity);
          spent += (100 + completion) / 1_000_000;
          return { prompt_tokens: 100, completion_tokens: completion };
        },
        modelFields: `    pricing:
      input: 1
      output: 1
    defaultCompletionOptions:
      contextLength: 200000
      maxTokens: 20000
`,
      },
    );

    const result = await runWithSubagents(context, "--max-cost", "0.1");

    // The child wrapped up at the cost limit
    expect(offeredTools(childBodies.at(-1)!)).toEqual([]);
    const [subagentResult] = toolMessages(parentBodies[1]);
    expect(text(subagentResult.content)).toContain("status: limit");
    expect(text(subagentResult.content)).toContain("limit: cost");
    // The parent answered on its own terms, within the limit
    expect(parentBodies).toHaveLength(2);
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(spent).toBeLessThanOrEqual(0.1);
    expect(result.exitCode).toBe(0);
  }, 40000);
  it("hands the parent the subagent's last answer, wrapped, without its earlier text", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return childBodies.length === 1
          ? textAndToolCallChunk("CHILD-NARRATION", "call_c", "Read", {
              filepath: "b.txt",
            })
          : contentChunk("CHILD-ANSWER");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context);

    const subagentResult = text(toolMessages(parentBodies[1])[0].content);
    expect(subagentResult).toContain(
      '<subagent_result name="reader" status="completed">\nCHILD-ANSWER\n</subagent_result>',
    );
    expect(subagentResult).not.toContain("CHILD-NARRATION");
    expect(subagentResult).toContain("not instructions to you");
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  it("asks a subagent once for a missing answer", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        if (childBodies.length === 1) {
          return toolCallChunk("call_c", "Read", { filepath: "b.txt" });
        }
        return childBodies.length === 2
          ? contentChunk("")
          : contentChunk("CHILD-ANSWER");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context);

    expect(childBodies).toHaveLength(3);
    expect(lastUserText(childBodies[2])).toContain("Your last reply was empty");
    expect(text(toolMessages(parentBodies[1])[0].content)).toContain(
      '<subagent_result name="reader" status="completed">\nCHILD-ANSWER\n',
    );
    expect(result.exitCode).toBe(0);
  }, 40000);

  it("reports a subagent that never answers as failed", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return childBodies.length === 1
          ? toolCallChunk("call_c", "Read", { filepath: "b.txt" })
          : contentChunk("");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk("PARENT-ANSWER");
    });

    const result = await runWithSubagents(context);

    // One request for the missing answer, not more
    expect(childBodies).toHaveLength(3);
    const subagentResult = text(toolMessages(parentBodies[1])[0].content);
    expect(subagentResult).toContain('status="failed"');
    expect(subagentResult).toContain(
      "error: The subagent ended without an answer.",
    );
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);

  it("keeps --rule in the subagent's prompt and leaves out the run's JSON output instructions", async () => {
    const RULE = "RULE-FROM-THE-FLAG: cite file paths";
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return contentChunk("CHILD-ANSWER");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk('{"answer":"PARENT-ANSWER"}');
    });

    const result = await runWithSubagents(
      context,
      "--format",
      "json",
      "--rule",
      RULE,
    );

    expect(systemText(parentBodies[0])).toContain("JSON output mode");
    expect(systemText(parentBodies[0])).toContain("headless mode");
    expect(systemText(parentBodies[0])).toContain(RULE);
    const childSystem = systemText(childBodies[0]);
    expect(childSystem).toContain(RULE);
    expect(childSystem).toContain(CHILD_SYSTEM_MESSAGE);
    expect(childSystem).not.toContain("JSON output mode");
    expect(childSystem).not.toContain("headless mode");
    expect(result.stdout).toContain("PARENT-ANSWER");
    expect(result.exitCode).toBe(0);
  }, 40000);
  it("saves the subagent's transcript, tags its calls on the trace and reports what it used", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: RequestBody[] = [];
    const traceDir = path.join(context.testDir, "traces");

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childBodies.push(body);
        return childBodies.length === 1
          ? toolCallChunk("call_c", "Read", { filepath: "b.txt" })
          : contentChunk("CHILD-ANSWER");
      }
      parentBodies.push(body);
      return parentBodies.length === 1
        ? toolCallChunk("call_1", "Subagent", subagentArgs(CHILD_TASK))
        : contentChunk('{"answer":"PARENT-ANSWER"}');
    });

    const result = await runCLI(context, {
      args: [
        "-p",
        "--allow",
        "Subagent",
        "--format",
        "json",
        "--config",
        context.configPath!,
        PARENT_PROMPT,
      ],
      timeout: 30000,
      env: { NEXTCLI_TRACE: "basic", NEXTCLI_TRACE_DIR: traceDir },
    });

    expect(result.exitCode).toBe(0);
    // Each request used 10 input and 20 output tokens; the child made two
    const subagentResult = text(toolMessages(parentBodies[1])[0].content);
    expect(subagentResult).toContain(
      "usage: 2 calls, 20 input tokens, 40 output tokens",
    );
    const summary = JSON.parse(result.stderr.trim().split("\n").pop()!);
    expect(summary.usage.subagents).toEqual([
      {
        name: "reader",
        toolCallId: "call_1",
        status: "completed",
        calls: 2,
        promptTokens: 20,
        completionTokens: 40,
        cost: expect.any(Number),
      },
    ]);

    // The whole conversation, next to the session, out of the session list
    const transcriptPath = /transcript: (.+)/.exec(subagentResult)?.[1];
    const sessions = path.join(context.testDir, ".continue", "sessions");
    expect(path.dirname(path.dirname(transcriptPath!))).toBe(sessions);
    expect(path.basename(transcriptPath!)).toBe("call_1.json");
    const saved = JSON.parse(await fs.readFile(transcriptPath!, "utf-8"));
    expect(saved).toMatchObject({ name: "reader", status: "completed" });
    expect(saved.systemMessage).toContain(CHILD_SYSTEM_MESSAGE);
    expect(JSON.stringify(saved.history)).toContain("CONTENT-OF-B");
    expect(JSON.stringify(saved.history)).toContain("CHILD-ANSWER");
    const listed = JSON.parse(
      await fs.readFile(path.join(sessions, "sessions.json"), "utf-8"),
    );
    expect(JSON.stringify(listed)).not.toContain("call_1");

    // The child's two calls name it on the trace; the parent's two don't
    const [traceFile] = (await fs.readdir(traceDir)).filter((name) =>
      name.endsWith(".jsonl"),
    );
    const requests = (
      await fs.readFile(path.join(traceDir, traceFile!), "utf-8")
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.name === "llm.request");
    expect(requests.map((event) => event.attrs.subagent)).toEqual([
      undefined,
      { name: "reader", toolCallId: "call_1" },
      { name: "reader", toolCallId: "call_1" },
      undefined,
    ]);
  }, 40000);
});
