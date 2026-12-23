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

describe("E2E: cn review --config", () => {
  let context: any;
  let mockServer: MockLLMServer;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    mockServer = await setupMockLLMTest(context, { response: "No issues" });

    // A review agent on main (cn review takes checks from the base commit)
    // and a branch with one change
    const repo = context.testDir;
    await fs.mkdir(path.join(repo, ".continue", "agents"), { recursive: true });
    const git = (cmd: string) => execSync(`git ${cmd}`, { cwd: repo });
    git("init -q -b main");
    git("config user.email test@example.com");
    git("config user.name test");
    await fs.writeFile(path.join(repo, "a.txt"), "a\n");
    await fs.writeFile(
      path.join(repo, ".continue", "agents", "r.md"),
      "---\nname: R\ndescription: test\n---\nReview the change.\n",
    );
    git("add a.txt .continue/agents");
    git("commit -qm init");
    git("checkout -qb feature");
    await fs.writeFile(path.join(repo, "a.txt"), "a\nb\n");
    git("add a.txt");
    git("commit -qm change");
  });

  afterEach(async () => {
    await cleanupMockLLMServer(mockServer);
    await cleanupTestContext(context);
  });

  it("gives the review worker the config from the flag", async () => {
    // The test home has no config.yaml, so only the flag can supply one
    const result = await runCLI(context, {
      args: [
        "review",
        "--config",
        context.configPath,
        "--base",
        "main",
        "--format",
        "json",
      ],
      env: { FORCE_NO_TTY: "true" },
      timeout: 60000,
      expectError: true,
    });

    expect(result.stdout + result.stderr).not.toContain("no hosted API");
    expect(mockServer.requests.length).toBeGreaterThan(0);
  }, 70000);

  it("resolves a relative --config path against the user's directory, not the worktree", async () => {
    // Gitignored files are not copied into the review worktree, so the worker
    // can only find this config if the path was resolved before it chdirs.
    const repo = context.testDir;
    await fs.writeFile(path.join(repo, ".gitignore"), "ignored-config.yaml\n");
    await fs.copyFile(
      context.configPath,
      path.join(repo, "ignored-config.yaml"),
    );

    const result = await runCLI(context, {
      args: [
        "review",
        "--config",
        "./ignored-config.yaml",
        "--base",
        "main",
        "--format",
        "json",
      ],
      env: { FORCE_NO_TTY: "true" },
      timeout: 60000,
      expectError: true,
    });

    expect(result.stdout + result.stderr).not.toContain("no hosted API");
    expect(mockServer.requests.length).toBeGreaterThan(0);
  }, 70000);
});
