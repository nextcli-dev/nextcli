import * as http from "http";
import type { AddressInfo } from "net";
import path from "path";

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

const PARAGRAPH = `<p>${"The index stays local, and each chunk is embedded once. ".repeat(6)}</p>`;
// Minified: no <head> or <body> tags
const PAGE = `<!doctype html><title>Indexing guide</title><nav>Site menu</nav><article><h2>Embeddings</h2>${PARAGRAPH}${PARAGRAPH}</article><script>window.x = 1</script>`;

describe("E2E: Fetch reads a page into markdown", () => {
  let context: any;
  let mockServer: MockLLMServer | undefined;
  let site: http.Server;
  let pageUrl: string;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    site = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    pageUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/guide`;
  });

  afterEach(async () => {
    if (mockServer) await cleanupMockLLMServer(mockServer);
    await new Promise((resolve) => site.close(resolve));
    await cleanupTestContext(context);
  });

  it("gives the model the article, without the menu or scripts", async () => {
    const requests: any[] = [];
    mockServer = await setupMockLLMTest(context, {
      customHandler: (req, res) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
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
                      id: "call_fetch",
                      type: "function",
                      function: {
                        name: "Fetch",
                        arguments: JSON.stringify({ url: pageUrl }),
                      },
                    },
                  ],
                }
              : { content: "Read it." };
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`,
          );
          res.write(`data: [DONE]\n\n`);
          res.end();
        });
      },
    });

    const result = await runCLI(context, {
      args: [
        "-p",
        "--allow",
        "Fetch",
        "--allow-private-fetch",
        "--config",
        context.configPath,
        "Read the guide",
      ],
      timeout: 30000,
    });

    expect(result.exitCode).toBe(0);
    const toolResult = JSON.stringify(
      (requests[1]?.messages ?? []).filter((m: any) => m.role === "tool"),
    );
    expect(toolResult).toContain("## Embeddings");
    expect(toolResult).toContain("each chunk is embedded once");
    expect(toolResult).not.toContain("Site menu");
    expect(toolResult).not.toContain("window.x");
  }, 40000);
});
