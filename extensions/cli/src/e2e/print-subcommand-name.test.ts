import { existsSync } from "fs";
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

// Commander runs a command whose name is the first operand, so a prompt that
// is a command name must not reach it under -p
describe("E2E: cn -p with a prompt that names a command", () => {
  let context: any;
  let mockServer: MockLLMServer;

  beforeEach(async () => {
    context = await createTestContext(
      process.env.CN_TEST_BIN ?? path.resolve("dist/cn.js"),
    );
    mockServer = await setupMockLLMTest(context, { response: "Hello" });
  });

  afterEach(async () => {
    await cleanupMockLLMServer(mockServer);
    await cleanupTestContext(context);
  });

  it.each([
    [["-p", "--config", "CONFIG", "review"]],
    [["-p", "--config", "CONFIG", "--", "review"]],
    [["--config", "CONFIG", "review", "-p"]],
  ])("refuses %j instead of starting a review", async (args) => {
    const result = await runCLI(context, {
      args: args.map((a) => (a === "CONFIG" ? context.configPath : a)),
      expectError: true,
      timeout: 15000,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      '"review" is a cn command, so -p can\'t send it as a prompt',
    );
    expect(mockServer.requests).toHaveLength(0);
  });

  it("refuses `cn -p trust` without trusting the folder", async () => {
    const result = await runCLI(context, {
      args: ["-p", "--config", context.configPath, "trust"],
      expectError: true,
      timeout: 15000,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('"trust" is a cn command');
    // The test's home is its directory, so the store would be here
    expect(
      existsSync(
        path.join(context.testDir, ".continue", "trusted-folders.json"),
      ),
    ).toBe(false);
  });

  it("still sends a prompt that only starts with a command name", async () => {
    const result = await runCLI(context, {
      args: ["-p", "--config", context.configPath, "review my code"],
      timeout: 30000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Hello");
    expect(mockServer.requests.length).toBeGreaterThan(0);
  });

  it("still runs `cn trust` without -p", async () => {
    const result = await runCLI(context, { args: ["trust"], timeout: 15000 });

    expect(result.exitCode).toBe(0);
    expect(
      existsSync(
        path.join(context.testDir, ".continue", "trusted-folders.json"),
      ),
    ).toBe(true);
  });
});
