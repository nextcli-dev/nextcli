import fs from "fs";
import path from "path";

import {
  cleanupTestContext,
  createTestConfig,
  createTestContext,
  runCLI,
} from "../test-helpers/cli-helpers.js";

describe("E2E: options cn serve refuses", () => {
  let context: any;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    await createTestConfig(
      context,
      `name: Test Assistant
version: 1.0.0
schema: v1
models:
  - model: gpt-4
    provider: openai
    apiKey: test-key
    roles:
      - chat`,
    );
  });

  afterEach(async () => {
    await cleanupTestContext(context);
  });

  it("refuses an id that would put the session file outside the sessions folder", async () => {
    const result = await runCLI(context, {
      args: ["serve", "--id", "../escaped", "--config", context.configPath],
      env: { OPENAI_API_KEY: "test-key" },
      expectError: true,
      timeout: 15000,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr + result.stdout).toContain(
      `--id "../escaped" can't name a session`,
    );
    expect(
      fs.existsSync(path.join(context.testDir, ".continue", "escaped.json")),
    ).toBe(false);
  });

  it("refuses the session index's own name", async () => {
    const result = await runCLI(context, {
      args: ["serve", "--id", "sessions", "--config", context.configPath],
      env: { OPENAI_API_KEY: "test-key" },
      expectError: true,
      timeout: 15000,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr + result.stdout).toContain(
      `--id "sessions" can't name a session`,
    );
  });

  it.each([
    ["--max-turns", "--max-turns must be a positive number (got 0)"],
    ["--max-subagents", "--max-subagents must be a whole number above 0"],
  ])("says why it doesn't start with %s 0", async (flag, message) => {
    const result = await runCLI(context, {
      args: ["serve", flag, "0", "--config", context.configPath],
      env: { OPENAI_API_KEY: "test-key" },
      expectError: true,
      timeout: 15000,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
  });
});
