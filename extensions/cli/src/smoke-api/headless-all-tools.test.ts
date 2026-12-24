import { execFileSync, execSync } from "child_process";
import fs from "fs/promises";
import path from "path";

import { describe, it, expect, beforeEach, afterEach } from "vitest";

import {
  createSmokeContext,
  cleanupSmokeContext,
  writeAnthropicConfig,
  runHeadless,
  type SmokeTestContext,
} from "./smoke-api-helpers.js";

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// The run offers Search only when ripgrep is on PATH (getAllAvailableTools)
function isRipgrepInstalled(): boolean {
  try {
    execFileSync("rg", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// One step per built-in tool that a headless run offers the default model:
// Diff isn't offered, and a capable model gets MultiEdit instead of Edit.
// Asked for a tool it doesn't have, the model improvises and sometimes ends
// its turn there, before ALL_TOOLS_DONE.
function buildPrompt(): string {
  const steps = [
    'List: list the files in the current directory "."',
    'Write: create a file called "created.txt" with content "smoke test"',
    'Read: read the file "created.txt"',
    'MultiEdit: edit "seed.txt" — replace "line one" with "LINE ONE" and "line two" with "LINE TWO"',
    ...(isRipgrepInstalled()
      ? ['Search: search for "LINE" in the current directory "."']
      : []),
    'Bash: run the command "echo tool-test-ok"',
    'Fetch: fetch the URL "https://httpbin.org/get"',
    'Checklist: create a checklist with a single item "smoke test passed"',
  ];
  return `You have access to tools. I need you to call EACH of the following tools in order, then say "ALL_TOOLS_DONE" when finished.

${steps.map((step, i) => `${i + 1}. ${step}`).join("\n")}

After all tools complete, say exactly "ALL_TOOLS_DONE" as your final message.`;
}

describe.skipIf(!ANTHROPIC_API_KEY)(
  "Smoke: Headless → all tools round-trip",
  () => {
    let ctx: SmokeTestContext;

    beforeEach(async () => {
      ctx = await createSmokeContext();
      await writeAnthropicConfig(ctx, ANTHROPIC_API_KEY!);

      // Seed a file for the model to read/edit
      await fs.writeFile(
        path.join(ctx.testDir, "seed.txt"),
        "line one\nline two\nline three\n",
      );

      // A git repository, as cn usually runs in one
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@test.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@test.com",
      };
      execSync("git init", { cwd: ctx.testDir, env: gitEnv });
      execSync("git add .", { cwd: ctx.testDir, env: gitEnv });
      execSync('git commit -m "init"', { cwd: ctx.testDir, env: gitEnv });
    });

    afterEach(async () => {
      await cleanupSmokeContext(ctx);
    });

    it("should exercise each built-in tool the run offers and complete successfully", async () => {
      const result = await runHeadless(
        ctx,
        ["-p", "--auto", "--config", ctx.configPath, buildPrompt()],
        { timeout: 120000 },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("ALL_TOOLS_DONE");
      // Write and MultiEdit really ran
      const created = await fs.readFile(
        path.join(ctx.testDir, "created.txt"),
        "utf-8",
      );
      expect(created.trim()).toBe("smoke test");
      expect(
        await fs.readFile(path.join(ctx.testDir, "seed.txt"), "utf-8"),
      ).toBe("LINE ONE\nLINE TWO\nline three\n");
    }, 180000);
  },
);
