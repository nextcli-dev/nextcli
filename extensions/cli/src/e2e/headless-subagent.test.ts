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

// The subagent's prompt, so the mock can tell its requests from the parent's
const CHILD_TASK = "CHILD-TASK: read b.txt";

interface RequestMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
}

const text = (content: unknown) =>
  typeof content === "string" ? content : JSON.stringify(content ?? "");

const toolMessages = (body: { messages: RequestMessage[] }) =>
  body.messages.filter((m) => m.role === "tool");

function toolCallChunk(id: string, name: string, args: object): string {
  const delta = {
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

function contentChunk(content: string): string {
  return `data: ${JSON.stringify({
    choices: [{ delta: { content }, finish_reason: "stop", index: 0 }],
  })}\n\n`;
}

describe("E2E: headless subagent", () => {
  let context: CLITestContext;
  let mockServer: MockLLMServer;

  beforeEach(async () => {
    context = await createTestContext();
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
    await fs.writeFile(path.join(context.testDir, "a.txt"), "CONTENT-OF-A");
    await fs.writeFile(path.join(context.testDir, "b.txt"), "CONTENT-OF-B");

    const parentBodies: { messages: RequestMessage[] }[] = [];
    const childBodies: { messages: RequestMessage[] }[] = [];

    mockServer = await setupMockLLMTest(context, {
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
          const parsed = JSON.parse(body);
          const firstUser = parsed.messages.find(
            (m: RequestMessage) => m.role === "user",
          );
          const isChild = text(firstUser?.content).includes(CHILD_TASK);
          const bodies = isChild ? childBodies : parentBodies;
          bodies.push(parsed);

          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (isChild) {
            res.write(
              childBodies.length === 1
                ? toolCallChunk("call_1", "Read", { filepath: "b.txt" })
                : contentChunk("CHILD-ANSWER"),
            );
          } else if (parentBodies.length === 1) {
            res.write(toolCallChunk("call_1", "Read", { filepath: "a.txt" }));
          } else if (parentBodies.length === 2) {
            res.write(
              toolCallChunk("call_2", "Subagent", {
                description: "Read b.txt",
                prompt: CHILD_TASK,
                subagent_name: "reader",
              }),
            );
          } else {
            res.write(contentChunk("PARENT-ANSWER"));
          }
          res.write(
            `data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n`,
          );
          res.write(`data: [DONE]\n\n`);
          res.end();
        });
      },
    });

    // A subagent model next to the chat model, on the same mock server
    const configPath = context.configPath!;
    await fs.writeFile(
      configPath,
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

    const result = await runCLI(context, {
      args: [
        "-p",
        "--beta-subagent-tool",
        "--allow",
        "Subagent",
        "--config",
        configPath,
        "Compare a.txt and b.txt",
      ],
      timeout: 30000,
    });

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
});
