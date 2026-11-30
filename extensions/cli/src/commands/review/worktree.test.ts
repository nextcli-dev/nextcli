import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanupWorktree, createWorktree } from "./worktree.js";

describe("createWorktree", () => {
  const originalCwd = process.cwd();
  let repo: string;
  const worktrees: string[] = [];

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "cn-worktree-test-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git("add", "a.txt");
    git("commit", "-qm", "init");
    process.chdir(repo);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const worktree of worktrees.splice(0)) {
      await cleanupWorktree(worktree);
    }
    process.chdir(originalCwd);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("gives reviews started in the same millisecond their own worktrees", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    // Two cn review runs, each with its first check
    const created = await Promise.all([createWorktree(0), createWorktree(0)]);
    worktrees.push(...created);

    expect(created[0]).not.toBe(created[1]);
    for (const worktree of created) {
      // Git for Windows may check it out with CRLF
      expect(
        fs.readFileSync(path.join(worktree, "a.txt"), "utf-8").trimEnd(),
      ).toBe("a");
    }
  });
});
