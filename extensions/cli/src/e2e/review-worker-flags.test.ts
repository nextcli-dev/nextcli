import { execSync } from "child_process";
import {
  existsSync,
  promises as fs,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "fs";
import * as http from "http";
import os from "os";
import path from "path";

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

interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** A model that asks for these tool calls first, then answers */
function toolCallingModel(
  first: ToolCall[] | "forever",
  requests: any[],
  answer = "Done.",
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  return (req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/chat/completions") {
        res.writeHead(404);
        res.end();
        return;
      }
      requests.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const calls: ToolCall[] =
        first === "forever"
          ? [{ name: "List", arguments: { dirpath: "." } }]
          : requests.length === 1
            ? first
            : [];
      if (calls.length > 0) {
        const toolCalls = calls.map((call, index) => ({
          index,
          id: `call_${requests.length}_${index}`,
          type: "function",
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        }));
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls }, index: 0 }] })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: answer }, index: 0 }] })}\n\n`,
        );
      }
      res.write(
        `data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n`,
      );
      res.write(`data: [DONE]\n\n`);
      res.end();
    });
  };
}

describe("E2E: cn review takes the operator's restrictions and limits", () => {
  let context: any;
  let mockServer: MockLLMServer | undefined;
  let requests: any[];
  let outside: string;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    requests = [];
    outside = mkdtempSync(path.join(os.tmpdir(), "cn-review-outside-"));

    const repo = context.testDir;
    await fs.mkdir(path.join(repo, ".claude", "checks"), { recursive: true });
    const git = (cmd: string) => execSync(`git ${cmd}`, { cwd: repo });
    git("init -q -b main");
    git("config user.email test@example.com");
    git("config user.name test");
    await fs.writeFile(path.join(repo, "a.txt"), "a\n");
    await fs.writeFile(
      path.join(repo, ".claude", "checks", "r.md"),
      "---\nname: R\n---\nReview the change.\n",
    );
    git("add a.txt .claude/checks");
    git("commit -qm init");
    git("checkout -qb feature");
    await fs.writeFile(path.join(repo, "a.txt"), "a\nb\n");
    git("commit -qam change");
  });

  afterEach(async () => {
    if (mockServer) await cleanupMockLLMServer(mockServer);
    rmSync(outside, { recursive: true, force: true });
    await cleanupTestContext(context);
  });

  const review = (...args: string[]) =>
    runCLI(context, {
      args: [
        "review",
        "--config",
        context.configPath,
        "--base",
        "main",
        ...args,
      ],
      env: { FORCE_NO_TTY: "true" },
      timeout: 60000,
      expectError: true,
    });

  const offeredTools = (request: any): string[] =>
    (request.tools ?? []).map((t: any) => t.function?.name);

  it("stops a check at --max-turns and exits 3", async () => {
    mockServer = await setupMockLLMTest(context, {
      customHandler: toolCallingModel("forever", requests),
    });

    const result = await review("--max-turns", "2", "--format", "json");

    expect(requests.length).toBeGreaterThan(0);
    expect(requests.length).toBeLessThanOrEqual(2);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout).reviews[0].limitReached).toBe("turns");
  }, 70000);

  it("refuses --allow instead of dropping it", async () => {
    mockServer = await setupMockLLMTest(context, {
      customHandler: toolCallingModel([], requests),
    });

    const result = await review("--allow", "Bash");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("cn review doesn't take --allow");
    expect(requests).toHaveLength(0);
  }, 70000);

  it("writes inside its worktree only", async () => {
    const outsideFile = path.join(outside, "planted.txt");
    mockServer = await setupMockLLMTest(context, {
      customHandler: toolCallingModel(
        [
          {
            name: "Write",
            arguments: { filepath: outsideFile, content: "x" },
          },
          {
            name: "Write",
            arguments: { filepath: "inside.txt", content: "fixed\n" },
          },
        ],
        requests,
      ),
    });

    const result = await review("--format", "json");

    expect(existsSync(outsideFile)).toBe(false);
    const report = JSON.parse(result.stdout);
    expect(report.reviews[0].status).toBe("fail");
    expect(report.reviews[0].patch).toContain("inside.txt");
    expect(result.exitCode).toBe(1);
  }, 70000);

  /** Asks to Read a file outside the repository, then the changed file */
  const readOutsideThenInside = (answer?: string) => {
    const secret = path.join(outside, "secret.txt");
    writeFileSync(secret, "SECRET-OUTSIDE\n");
    return toolCallingModel(
      [
        { name: "Read", arguments: { filepath: secret } },
        { name: "Read", arguments: { filepath: "a.txt" } },
      ],
      requests,
      answer,
    );
  };

  /** What the second request told the model about its tool calls */
  const toolResults = (): string =>
    JSON.stringify(
      (requests[1]?.messages ?? []).filter((m: any) => m.role === "tool"),
    );

  it("reads inside its worktree only", async () => {
    mockServer = await setupMockLLMTest(context, {
      customHandler: readOutsideThenInside(),
    });

    const result = await review("--format", "json");

    // A refused call ends a write-mode check, so the file never reaches the
    // model: there is no second request, and nothing quotes it
    expect(requests).toHaveLength(1);
    expect(result.stdout).not.toContain("SECRET-OUTSIDE");
    expect(JSON.parse(result.stdout).reviews[0].patch).toBe("");
  }, 70000);

  it("doesn't offer Write with --exclude Write", async () => {
    mockServer = await setupMockLLMTest(context, {
      customHandler: toolCallingModel(
        [
          {
            name: "Write",
            arguments: { filepath: "inside.txt", content: "fixed\n" },
          },
        ],
        requests,
      ),
    });

    const result = await review("--exclude", "Write", "--format", "json");

    expect(offeredTools(requests[0])).not.toContain("Write");
    // The other write tool is still offered (MultiEdit for a capable model)
    expect(offeredTools(requests[0])).toContain("MultiEdit");
    const report = JSON.parse(result.stdout);
    expect(report.reviews[0].patch).toBe("");
    expect(report.reviews[0].status).toBe("pass");
    expect(result.exitCode).toBe(0);
  }, 70000);

  describe("--readonly", () => {
    const failAnswer = JSON.stringify({
      verdict: "FAIL",
      summary: "b is wrong.",
      complete: true,
      findings: [{ file: "a.txt", line: 2, title: "Bad b", details: "Use c." }],
    });

    it("fails a check on a FAIL verdict and offers no write tool", async () => {
      mockServer = await setupMockLLMTest(context, {
        customHandler: toolCallingModel(
          [{ name: "Read", arguments: { filepath: "a.txt" } }],
          requests,
          failAnswer,
        ),
      });

      const result = await review("--readonly", "--format", "json");

      const offered = offeredTools(requests[0]);
      for (const tool of ["Edit", "MultiEdit", "Write"]) {
        expect(offered).not.toContain(tool);
      }
      expect(offered).toContain("Read");
      const report = JSON.parse(result.stdout);
      expect(report.reviews[0].status).toBe("fail");
      expect(report.reviews[0].patch).toBe("");
      expect(report.reviews[0].verdict.findings[0].title).toBe("Bad b");
      expect(result.exitCode).toBe(1);
    }, 70000);

    it("doesn't write when the model asks to anyway", async () => {
      mockServer = await setupMockLLMTest(context, {
        customHandler: toolCallingModel(
          [
            {
              name: "Write",
              arguments: { filepath: "inside.txt", content: "fixed\n" },
            },
          ],
          requests,
          failAnswer,
        ),
      });

      const result = await review("--readonly", "--format", "json");

      // The refused call doesn't cost the verdict that follows it
      const review0 = JSON.parse(result.stdout).reviews[0];
      expect(review0.patch).toBe("");
      expect(review0.status).toBe("fail");
      expect(review0.verdict.findings[0].title).toBe("Bad b");
    }, 70000);

    it("reads inside its worktree only", async () => {
      mockServer = await setupMockLLMTest(context, {
        customHandler: readOutsideThenInside(failAnswer),
      });

      const result = await review("--readonly", "--format", "json");

      expect(toolResults()).not.toContain("SECRET-OUTSIDE");
      expect(toolResults()).toContain(
        "reads only inside the working directory",
      );
      expect(toolResults()).toContain("a\\nb");
      // The refused read doesn't cost the verdict
      expect(JSON.parse(result.stdout).reviews[0].status).toBe("fail");
    }, 70000);

    it("passes a check on a PASS verdict and shows it in the text report", async () => {
      mockServer = await setupMockLLMTest(context, {
        customHandler: toolCallingModel(
          [],
          requests,
          '{"verdict": "PASS", "summary": "Fine.", "findings": []}',
        ),
      });

      const result = await review("--readonly");

      expect(result.stdout).toContain("✓ R");
      expect(result.stdout).toContain("1 of 1 reviews passed.");
      expect(result.exitCode).toBe(0);
    }, 70000);

    it("doesn't pass a check whose verdict says it didn't finish", async () => {
      mockServer = await setupMockLLMTest(context, {
        customHandler: toolCallingModel(
          [],
          requests,
          '{"verdict": "PASS", "summary": "Checked half.", "complete": false, "findings": []}',
        ),
      });

      const result = await review("--readonly", "--format", "json");

      const report = JSON.parse(result.stdout);
      expect(report.reviews[0].status).toBe("incomplete");
      expect(report.summary.passed).toBe(0);
      expect(report.summary.incomplete).toBe(1);
      expect(result.exitCode).toBe(3);
    }, 70000);

    it("marks a PASS that a limit cut short as incomplete", async () => {
      mockServer = await setupMockLLMTest(context, {
        customHandler: toolCallingModel(
          [],
          requests,
          '{"verdict": "PASS", "summary": "Fine.", "complete": true, "findings": []}',
        ),
      });

      // The only call is already the last one
      const result = await review(
        "--readonly",
        "--max-turns",
        "1",
        "--format",
        "json",
      );

      const review0 = JSON.parse(result.stdout).reviews[0];
      expect(review0.status).toBe("incomplete");
      expect(review0.verdict.complete).toBe(false);
      expect(result.exitCode).toBe(3);
    }, 70000);

    it("errors on an answer without a verdict", async () => {
      mockServer = await setupMockLLMTest(context, {
        customHandler: toolCallingModel([], requests, "Looks fine to me."),
      });

      const result = await review("--readonly", "--format", "json");

      const report = JSON.parse(result.stdout);
      expect(report.reviews[0].status).toBe("error");
      expect(report.reviews[0].error).toContain("without a verdict");
      expect(result.exitCode).toBe(1);
    }, 70000);

    it("refuses --fix", async () => {
      mockServer = await setupMockLLMTest(context, {
        customHandler: toolCallingModel([], requests),
      });

      const result = await review("--readonly", "--fix");

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("--fix and --patch don't apply");
      expect(requests).toHaveLength(0);
    }, 70000);
  });
});
