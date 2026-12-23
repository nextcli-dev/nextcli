import { execSync } from "child_process";
import { promises as fs } from "fs";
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

// What a script reading `cn review` gets on stdout
describe("E2E: cn review output", () => {
  let context: any;
  let mockServer: MockLLMServer;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    // An answer and no edit: the check passes
    mockServer = await setupMockLLMTest(context, { response: "No issues" });

    const repo = context.testDir;
    await fs.mkdir(path.join(repo, ".claude", "checks"), { recursive: true });
    const git = (cmd: string) => execSync(`git ${cmd}`, { cwd: repo });
    git("init -q -b main");
    git("config user.email test@example.com");
    git("config user.name test");
    await fs.writeFile(path.join(repo, "a.txt"), "a\n");
    await fs.writeFile(
      path.join(repo, ".claude", "checks", "r.md"),
      "---\nname: Review R\n---\nReview the change.\n",
    );
    git("add a.txt .claude/checks");
    git("commit -qm init");
    git("checkout -qb feature");
    await fs.writeFile(path.join(repo, "a.txt"), "a\nb\n");
    git("commit -qam change");
  });

  afterEach(async () => {
    await cleanupMockLLMServer(mockServer);
    await cleanupTestContext(context);
  });

  const review = (...args: string[]) =>
    runCLI(context, {
      args: ["review", "--config", context.configPath, ...args],
      env: { FORCE_NO_TTY: "true" },
      timeout: 60000,
      expectError: true,
    });

  it.each([
    [["--base", "main", "--format", "json"]],
    [["--format=json", "--base", "main"]],
  ])(
    "prints a JSON report with %j",
    async (args) => {
      const result = await review(...args);

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.summary).toEqual({
        total: 1,
        passed: 1,
        failed: 0,
        errored: 0,
        incomplete: 0,
      });
      expect(report.reviews[0].name).toBe("Review R");
    },
    70000,
  );

  it("names a passing check in the text report", async () => {
    const result = await review("--base", "main");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("✓ Review R");
    expect(result.stdout).toContain("1 of 1 reviews passed.");
    expect(result.stdout).not.toContain("nextcli.dev");
  }, 70000);

  it("prints JSON when there is nothing to review", async () => {
    const result = await review("--base", "HEAD", "--format", "json");

    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.reviews).toEqual([]);
    expect(report.message).toContain("No changes detected");
    expect(mockServer.requests).toHaveLength(0);
  }, 70000);

  it("refuses an unknown format", async () => {
    const result = await review("--base", "main", "--format", "yaml");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      '--format must be text or json (got "yaml")',
    );
    expect(mockServer.requests).toHaveLength(0);
  }, 70000);
});
