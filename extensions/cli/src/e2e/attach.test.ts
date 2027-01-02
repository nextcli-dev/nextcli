import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";

import { createServeClient } from "../attach/serveClient.js";
import {
  cleanupTestContext,
  createTestContext,
  runCLI,
  type CLITestContext,
} from "../test-helpers/cli-helpers.js";
import { startServe, type CnServe } from "../test-helpers/cn-serve.js";
import {
  cleanupMockLLMServer,
  setupMockLLMTest,
  type MockLLMServer,
} from "../test-helpers/mock-llm-server.js";

const sse = (delta: object, finishReason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason, index: 0 }] })}\n\n`;

async function unusedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as net.AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe("E2E: cn attach", () => {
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

  it("documents --url in cn attach --help and rejects invalid or unreachable URLs", async () => {
    const help = await runCLI(context, { args: ["attach", "--help"] });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--url");
    expect(help.stdout).toContain("http://127.0.0.1:8000");

    const invalid = await runCLI(context, {
      args: ["attach", "--url", "not-a-url"],
    });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("Invalid serve URL");

    const port = await unusedPort();
    const unreachable = await runCLI(context, {
      args: ["attach", "--url", `http://127.0.0.1:${port}`],
    });
    expect(unreachable.exitCode).toBe(1);
    expect(unreachable.stderr).toContain("Could not reach cn serve");
  });

  it("refuses a server that isn't cn serve", async () => {
    const other = http.createServer((_req, res) => res.end('{"status":"ok"}'));
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const { port } = other.address() as net.AddressInfo;
    try {
      const result = await runCLI(context, {
        args: ["attach", "--url", `http://127.0.0.1:${port}`],
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        `Could not reach cn serve at http://127.0.0.1:${port}: The response is not a cn serve session`,
      );
    } finally {
      other.close();
    }
  });

  it("drives a real cn serve session through the attach HTTP client and guards TTY-less attach", async () => {
    let requestCount = 0;
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          requestCount += 1;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (requestCount === 1) {
            res.write(
              sse({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_write_1",
                    type: "function",
                    function: {
                      name: "Write",
                      arguments: JSON.stringify({
                        filepath: "attached.txt",
                        content: "written via attach",
                      }),
                    },
                  },
                ],
              }),
            );
          } else {
            res.write(sse({ content: "ATTACHED-DONE" }, "stop"));
          }
          res.write(
            `data: {"usage":{"prompt_tokens":12,"completion_tokens":18}}\n\n`,
          );
          res.write(`data: [DONE]\n\n`);
          res.end();
        });
      },
    });

    server = await startServe(context);
    const url = server.base;

    // Built cn attach reaches the live server, then refuses to start TUI without a TTY
    const noTty = await runCLI(context, {
      args: ["attach", "--url", url],
    });
    expect(noTty.exitCode).toBe(1);
    expect(noTty.stderr).toContain("No TTY available");

    // Drive the full interactive flow via the exact ServeClient AttachChat uses
    const client = createServeClient(url);
    const initial = await client.getState();
    expect(initial.mode).toBe("normal");
    expect(initial.modelTitle).toBeTruthy();
    expect(fs.realpathSync(initial.session.workspaceDirectory)).toBe(
      fs.realpathSync(context.testDir),
    );

    expect(await client.sendMessage("Write a file")).toEqual({
      queued: true,
      position: 1,
    });

    const waiting = await server.waitForState(
      "Write permission request",
      (s) => !!s.pendingPermission && !!s.context,
    );
    expect(waiting.pendingPermission?.toolName).toBe("Write");

    const answered = await client.answerPermission({
      requestId: waiting.pendingPermission!.requestId,
      approved: true,
    });
    expect(answered).toEqual({ success: true, approved: true });

    const completed = await server.waitForState(
      "assistant completion",
      (s) =>
        !s.isProcessing &&
        s.session.history.at(-1)?.message.content === "ATTACHED-DONE",
    );
    expect(
      fs.readFileSync(path.join(context.testDir, "attached.txt"), "utf8"),
    ).toBe("written via attach");
    expect(completed.session.usage.promptTokens).toBeGreaterThan(0);

    // Pause when idle returns success: false cleanly
    expect(await client.pause()).toMatchObject({ success: false });

    // /diff in non-git temp dir returns 404 ServeHttpError cleanly
    await expect(client.getDiff()).rejects.toMatchObject({
      name: "ServeHttpError",
      status: 404,
    });

    // /exit shuts down the serve process cleanly
    expect(await client.exitServer()).toMatchObject({ success: true });
    expect(await server.exited()).toBe(0);
  });
});
