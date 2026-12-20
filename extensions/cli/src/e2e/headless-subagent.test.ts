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

const subagentArgs = (prompt: string) => ({
  description: "Read a file",
  prompt,
  subagent_name: "reader",
});

// Starts the mock model; respond() returns the stream chunks for a request
async function startMockModel(
  context: CLITestContext,
  respond: (body: RequestBody) => string,
): Promise<MockLLMServer> {
  const server = await setupMockLLMTest(context, {
    customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        if (req.method !== "POST" || req.url !== "/chat/completions") {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(respond(JSON.parse(body)));
        res.write(
          `data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n`,
        );
        res.write(`data: [DONE]\n\n`);
        res.end();
      });
    },
  });

  // A subagent model next to the chat model, on the same mock server
  await fs.writeFile(
    context.configPath!,
    `${createMockLLMConfig(server)}  - name: reader
    model: gpt-4
    provider: openai
    apiKey: test-key
    apiBase: ${server.url}
    roles:
      - subagent
    chatOptions:
      baseSystemMessage: ${CHILD_SYSTEM_MESSAGE}
`,
  );
  return server;
}

const runWithSubagents = (context: CLITestContext, ...extraArgs: string[]) =>
  runCLI(context, {
    args: [
      "-p",
      "--beta-subagent-tool",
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
    context = await createTestContext();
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

  // Run side by side, the second child got the parent's conversation, and the
  // parent's last request lost both answers
  it("runs two subagents from one response one after the other", async () => {
    const parentBodies: RequestBody[] = [];
    const childBodies: Record<string, RequestBody[]> = { b: [], c: [] };

    mockServer = await startMockModel(context, (body) => {
      const task = firstUserText(body);
      const child = task.includes(CHILD_TASK)
        ? "b"
        : task.includes(CHILD_TASK_C)
          ? "c"
          : undefined;
      if (child) {
        const bodies = childBodies[child];
        bodies.push(body);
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

  // An edit computes the new file content when it is preprocessed. Done before
  // the subagent ran, the parent's edit wrote the old content back over the
  // subagent's.
  it("keeps a subagent's edit when the parent edits the same file after it", async () => {
    const notes = path.join(context.testDir, "notes.txt");
    await fs.writeFile(notes, "LINE-1\nLINE-2\n");
    let parentRequests = 0;
    let childRequests = 0;

    mockServer = await startMockModel(context, (body) => {
      if (firstUserText(body).includes(CHILD_TASK)) {
        childRequests++;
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
            editChunk(
              "call_3",
              body,
              {
                file_path: notes,
                old_string: "LINE-2",
                new_string: "PARENT-2",
              },
              1,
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
});
