import * as fs from "fs";
import * as http from "http";
import * as path from "path";

import {
  cleanupTestContext,
  createTestContext,
  type CLITestContext,
} from "../test-helpers/cli-helpers.js";
import {
  startServe,
  type CnServe,
  type ServerState,
} from "../test-helpers/cn-serve.js";
import {
  cleanupMockLLMServer,
  setupMockLLMTest,
  type MockLLMServer,
} from "../test-helpers/mock-llm-server.js";

interface RequestMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
}

const sse = (delta: object, finishReason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason, index: 0 }] })}\n\n`;

describe("E2E: cn serve /pause", () => {
  let context: CLITestContext;
  let mockServer: MockLLMServer | undefined;
  let server: CnServe | undefined;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
  });

  afterEach(async () => {
    await server?.stop();
    if (mockServer) {
      await cleanupMockLLMServer(mockServer);
    }
    await cleanupTestContext(context);
  });

  // Nobody answers a question the client was asked once the turn is paused
  it("takes back a pending permission and ends the paused turn", async () => {
    const requests: RequestMessage[][] = [];
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          const { messages } = JSON.parse(body);
          requests.push(messages);
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          // The first request writes a file, which asks; the rest answer
          res.write(
            requests.length === 1
              ? sse({
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "Write",
                        arguments: JSON.stringify({
                          filepath: "out.txt",
                          content: "x",
                        }),
                      },
                    },
                  ],
                })
              : sse({ content: "DONE" }, "stop"),
          );
          res.write(
            `data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n`,
          );
          res.write(`data: [DONE]\n\n`);
          res.end();
        });
      },
    });

    server = await startServe(context);
    const { post, getState, waitForState } = server;
    const writeCall = (state: ServerState) =>
      state.session.history
        .flatMap((item) => item.toolCallStates ?? [])
        .find((call) => call.toolCallId === "call_1");

    await post("/message", { message: "WRITE-IT" });
    const waiting = await waitForState(
      "the permission request and server context estimate",
      (s) => !!s.pendingPermission && !!s.context,
    );
    expect(waiting).toMatchObject({
      mode: "normal",
      modelTitle: expect.any(String),
      isCompacting: false,
      pendingPermission: {
        toolName: "Write",
        hasDynamicEvaluation: expect.any(Boolean),
      },
      context: {
        nearThreshold: expect.any(Boolean),
        percentage: expect.any(Number),
      },
    });
    expect(waiting.context!.used).toBeGreaterThan(0);
    expect(waiting.context!.window).toBeGreaterThan(0);
    expect(
      waiting.session.history.some((entry) => entry.message.role === "system"),
    ).toBe(false);

    expect(await post("/pause")).toMatchObject({ success: true });
    expect((await getState()).pendingPermission).toBeNull();

    // The paused turn ends: the call is canceled, not left waiting
    const paused = await waitForState(
      "the canceled Write call",
      (s) => writeCall(s)?.status === "canceled",
    );
    expect(writeCall(paused)?.output?.[0]?.content).toContain("interrupted");
    expect(fs.existsSync(path.join(context.testDir, "out.txt"))).toBe(false);

    // The next message runs, and the model sees why the call didn't run
    await post("/message", { message: "GO-ON" });
    const done = await waitForState(
      "the answer",
      (s) =>
        !s.isProcessing && s.session.history.at(-1)?.message.content === "DONE",
    );
    expect(done.session.usage.promptTokens).toBeGreaterThan(0);
    expect(done.session.usage.completionTokens).toBeGreaterThan(0);
    expect(requests).toHaveLength(2);
    const toolResult = requests[1].find((m) => m.tool_call_id === "call_1");
    expect(String(toolResult?.content)).toContain("interrupted");
  });
});
