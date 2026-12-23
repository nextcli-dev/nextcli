import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";

import { execaNode, type ResultPromise } from "execa";

import {
  cleanupTestContext,
  createTestContext,
  waitForPattern,
  type CLITestContext,
} from "../test-helpers/cli-helpers.js";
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

interface ToolCallState {
  toolCallId: string;
  status: string;
  output?: { content: string }[];
}

interface ServerState {
  isProcessing: boolean;
  pendingPermission: unknown;
  session: {
    history: {
      message: { role: string; content: unknown };
      toolCallStates?: ToolCallState[];
    }[];
  };
}

const sse = (delta: object, finishReason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason, index: 0 }] })}\n\n`;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("E2E: cn serve /pause", () => {
  let context: CLITestContext;
  let mockServer: MockLLMServer | undefined;
  let serve: ResultPromise | undefined;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
  });

  afterEach(async () => {
    serve?.kill();
    await serve?.catch(() => {});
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

    const port = await freePort();
    serve = execaNode(
      context.cliPath,
      ["serve", "--port", String(port), "--config", context.configPath!],
      {
        cwd: context.testDir,
        env: {
          ...process.env,
          CONTINUE_CLI_TEST: "true",
          HOME: context.testDir,
          USERPROFILE: context.testDir,
          HOMEDRIVE: path.parse(context.testDir).root,
          HOMEPATH: path.relative(
            path.parse(context.testDir).root,
            context.testDir,
          ),
        },
        reject: false,
      },
    );
    await waitForPattern(serve, "Server started on", 20000);

    const base = `http://localhost:${port}`;
    const post = async (route: string, body: object = {}) =>
      (
        await fetch(`${base}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json();
    const getState = async (): Promise<ServerState> =>
      (await fetch(`${base}/state`)).json();
    // Polls the server for a state: it has no other way to report one
    const waitForState = async (
      what: string,
      matches: (state: ServerState) => boolean,
    ): Promise<ServerState> => {
      const deadline = Date.now() + 10000;
      for (;;) {
        const state = await getState();
        if (matches(state)) {
          return state;
        }
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${what}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const writeCall = (state: ServerState) =>
      state.session.history
        .flatMap((item) => item.toolCallStates ?? [])
        .find((call) => call.toolCallId === "call_1");

    await post("/message", { message: "WRITE-IT" });
    await waitForState("the permission request", (s) => !!s.pendingPermission);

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
    await waitForState(
      "the answer",
      (s) =>
        !s.isProcessing && s.session.history.at(-1)?.message.content === "DONE",
    );
    expect(requests).toHaveLength(2);
    const toolResult = requests[1].find((m) => m.tool_call_id === "call_1");
    expect(String(toolResult?.content)).toContain("interrupted");
  });
});
