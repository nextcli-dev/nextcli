import * as fs from "fs/promises";
import * as http from "http";
import * as path from "path";

import {
  cleanupTestContext,
  createTestContext,
  type CLITestContext,
} from "../test-helpers/cli-helpers.js";
import { startServe, type CnServe } from "../test-helpers/cn-serve.js";
import {
  cleanupMockLLMServer,
  createMockLLMConfig,
  setupMockLLMTest,
  type MockLLMServer,
} from "../test-helpers/mock-llm-server.js";

const TASK = "CHILD-TASK: read b.txt";

interface RequestMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
}

const chunk = (delta: object) =>
  `data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`;

describe("E2E: background subagents in cn serve", () => {
  let context: CLITestContext;
  let mockServer: MockLLMServer;
  let server: CnServe;
  /** The main agent's requests, in order */
  let parent: RequestMessage[][];
  /** Resolves once the subagent's request came */
  let childAsked: Promise<void>;
  /** Lets the subagent's answer come */
  let answerChild: () => void;
  /** Resolves once the subagent's request lost its client */
  let childDropped: Promise<void>;

  beforeEach(async () => {
    parent = [];
    const asked = Promise.withResolvers<void>();
    childAsked = asked.promise;
    const childAnswer = Promise.withResolvers<void>();
    answerChild = childAnswer.resolve;
    const dropped = Promise.withResolvers<void>();
    childDropped = dropped.promise;

    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
        let data = "";
        req.on("data", (part) => (data += part));
        req.on("end", async () => {
          const { messages }: { messages: RequestMessage[] } = JSON.parse(data);
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (JSON.stringify(messages[1]).includes(TASK)) {
            res.on("close", () => {
              if (!res.writableEnded) dropped.resolve();
            });
            asked.resolve();
            await childAnswer.promise;
            res.write(chunk({ content: "CHILD-REPORT" }));
          } else {
            parent.push(messages);
            res.write(
              parent.length === 1
                ? chunk({
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: {
                          name: "Subagent",
                          arguments: JSON.stringify({
                            description: "Read b",
                            prompt: TASK,
                            subagent_name: "reader",
                            background: true,
                          }),
                        },
                      },
                    ],
                  })
                : chunk({ content: `ANSWER-${parent.length}` }),
            );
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
    server = await startServe(context, ["--allow", "Subagent"]);
  });

  afterEach(async () => {
    await server.stop();
    await cleanupMockLLMServer(mockServer);
    await cleanupTestContext(context);
  });

  /** The main agent has ended its turn, and its subagent works */
  const startSubagent = async () => {
    await server.post("/message", { message: "Compare the files" });
    await childAsked;
    return server.waitForState(
      "the end of the turn that started the subagent",
      ({ isProcessing, session }) =>
        !isProcessing && session.history.at(-1)?.message.content === "ANSWER-2",
    );
  };

  it("goes on after the turn, and its report starts the next one", async () => {
    const { subagents } = await startSubagent();
    expect(subagents).toMatchObject([
      { id: "subagent_1", name: "reader", task: "Read b", state: "running" },
    ]);

    answerChild();
    const state = await server.waitForState(
      "the turn on the report",
      ({ isProcessing, session }) =>
        !isProcessing && session.history.at(-1)?.message.content === "ANSWER-3",
    );

    expect(state.subagents).toEqual([]);
    expect(parent).toHaveLength(3);
    expect(String(parent[2].at(-1)!.content)).toContain(
      "CHILD-REPORT\n</subagent_result>",
    );
  }, 40000);

  it("is stopped when the server exits", async () => {
    await startSubagent();

    await server.post("/exit");
    await childDropped;

    expect(await server.exited()).toBe(0);
    expect(parent).toHaveLength(2);
  }, 40000);
});
