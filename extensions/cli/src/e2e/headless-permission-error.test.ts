/**
 * E2E test for headless mode permission errors
 * Verifies that when a tool requires permission in headless mode,
 * an appropriate error message is displayed suggesting the --auto flag
 */
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  cleanupTestContext,
  createTestContext,
  runCLI,
} from "../test-helpers/cli-helpers.js";
import {
  cleanupMockLLMServer,
  setupMockLLMTest,
  type MockLLMServer,
} from "../test-helpers/mock-llm-server.js";

describe("E2E: Headless Mode Permission Errors", () => {
  let context: any;
  let mockServer: MockLLMServer;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
  });

  afterEach(async () => {
    if (mockServer) {
      await cleanupMockLLMServer(mockServer);
    }
    await cleanupTestContext(context);
  });

  it("should succeed with --auto flag when tool requires permission", async () => {
    // Set up mock LLM to return a Write tool call
    let requestCount = 0;
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk.toString();
        });

        req.on("end", () => {
          if (req.method === "POST" && req.url === "/chat/completions") {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });

            requestCount++;
            if (requestCount > 1) {
              // After the tool result, end the turn without any text
              res.write(
                `data: {"choices":[{"delta":{},"finish_reason":"stop","index":0}]}\n\n`,
              );
              res.write(`data: [DONE]\n\n`);
              res.end();
              return;
            }

            // Send a Write tool call
            res.write(
              `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_write","type":"function","function":{"name":"Write"}}]},"index":0}]}\n\n`,
            );
            res.write(
              `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"filepath\\":\\"test.txt\\",\\"content\\":\\"hello\\"}"}}]},"index":0}]}\n\n`,
            );

            // Send usage data
            res.write(
              `data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n`,
            );

            // End the stream
            res.write(`data: [DONE]\n\n`);
            res.end();
          } else {
            res.writeHead(404);
            res.end("Not found");
          }
        });
      },
    });

    // Run CLI with --auto flag
    const result = await runCLI(context, {
      args: [
        "-p",
        "--auto",
        "--config",
        context.configPath,
        "Create a file test.txt",
      ],
      timeout: 15000,
    });

    // Should succeed
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("requires permission");
  }, 20000);

  it("should succeed with --allow flag for specific tool", async () => {
    // Set up mock LLM to return a Write tool call
    let requestCount = 0;
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req: http.IncomingMessage, res: http.ServerResponse) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk.toString();
        });

        req.on("end", () => {
          if (req.method === "POST" && req.url === "/chat/completions") {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });

            requestCount++;
            if (requestCount > 1) {
              // After the tool result, end the turn without any text
              res.write(
                `data: {"choices":[{"delta":{},"finish_reason":"stop","index":0}]}\n\n`,
              );
              res.write(`data: [DONE]\n\n`);
              res.end();
              return;
            }

            // Send a Write tool call
            res.write(
              `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_write","type":"function","function":{"name":"Write"}}]},"index":0}]}\n\n`,
            );
            res.write(
              `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"filepath\\":\\"test.txt\\",\\"content\\":\\"hello\\"}"}}]},"index":0}]}\n\n`,
            );

            // Send usage data
            res.write(
              `data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n`,
            );

            // End the stream
            res.write(`data: [DONE]\n\n`);
            res.end();
          } else {
            res.writeHead(404);
            res.end("Not found");
          }
        });
      },
    });

    // Run CLI with --allow Write flag
    const result = await runCLI(context, {
      args: [
        "-p",
        "--allow",
        "Write",
        "--config",
        context.configPath,
        "Create a file test.txt",
      ],
      timeout: 15000,
    });

    // Should succeed
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("requires permission");
  }, 20000);

  /** A model that asks for one tool call, then answers `{"done": true}` */
  function callThenAnswer(
    requests: any[],
    name: string,
    args: Record<string, unknown>,
  ) {
    return (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        requests.push(JSON.parse(body));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const delta =
          requests.length === 1
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name, arguments: JSON.stringify(args) },
                  },
                ],
              }
            : { content: '{"done": true}' };
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`,
        );
        res.write(`data: [DONE]\n\n`);
        res.end();
      });
    };
  }

  describe("a refused tool call", () => {
    /** A model that asks for Write, which a headless run refuses, then answers */
    const writeThenAnswer = (requests: any[]) =>
      callThenAnswer(requests, "Write", {
        filepath: "test.txt",
        content: "hello",
      });

    it("doesn't end a --format json run before its answer", async () => {
      const requests: any[] = [];
      mockServer = await setupMockLLMTest(context, {
        customHandler: writeThenAnswer(requests),
      });

      const result = await runCLI(context, {
        args: [
          "-p",
          "--format",
          "json",
          "--config",
          context.configPath,
          "Create a file test.txt",
        ],
        timeout: 15000,
      });

      expect(requests).toHaveLength(2);
      expect(result.stdout).toContain('{"done": true}');
      expect(result.exitCode).toBe(0);
    }, 20000);

    it("still ends a plain -p run", async () => {
      const requests: any[] = [];
      mockServer = await setupMockLLMTest(context, {
        customHandler: writeThenAnswer(requests),
      });

      await runCLI(context, {
        args: ["-p", "--config", context.configPath, "Create a file test.txt"],
        timeout: 15000,
        expectError: true,
      });

      expect(requests).toHaveLength(1);
    }, 20000);
  });
  describe("--confine-reads", () => {
    let secret: string;

    beforeEach(() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-confine-"));
      secret = path.join(dir, "secret.txt");
      fs.writeFileSync(secret, "SECRET-OUTSIDE\n");
    });

    afterEach(() => {
      fs.rmSync(path.dirname(secret), { recursive: true, force: true });
    });

    const run = (...flags: string[]) =>
      runCLI(context, {
        args: [
          "-p",
          "--readonly",
          "--format",
          "json",
          ...flags,
          "--config",
          context.configPath,
          "Review the change",
        ],
        timeout: 15000,
      });

    /** What the second request told the model about its tool call */
    const toolResult = (requests: any[]) =>
      JSON.stringify(
        (requests[1]?.messages ?? []).filter((m: any) => m.role === "tool"),
      );

    it("refuses a read outside the working directory, and the run answers", async () => {
      const requests: any[] = [];
      mockServer = await setupMockLLMTest(context, {
        customHandler: callThenAnswer(requests, "Read", { filepath: secret }),
      });

      const result = await run("--confine-reads");

      expect(toolResult(requests)).not.toContain("SECRET-OUTSIDE");
      expect(toolResult(requests)).toContain(
        "reads only inside the working directory",
      );
      expect(result.stdout).toContain('{"done": true}');
      expect(result.exitCode).toBe(0);
    }, 20000);

    it("reads it without the flag", async () => {
      const requests: any[] = [];
      mockServer = await setupMockLLMTest(context, {
        customHandler: callThenAnswer(requests, "Read", { filepath: secret }),
      });

      await run();

      expect(toolResult(requests)).toContain("SECRET-OUTSIDE");
    }, 20000);
  });
});
