import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { viewDiffTool } from "./viewDiff.js";

// A repository with a change in src, and the folder a commit can add that
// git takes for a repository of its own, whose config runs a program
describe("Diff", () => {
  const originalCwd = process.cwd();
  let dir: string;
  let marker: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "diff-repo-")));
    marker = path.join(dir, "ran");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    // On by default on Windows: git diff then warns on stderr and exits 0
    git("config", "core.autocrlf", "true");
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "old\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "changed\n");
    const evil = path.join(dir, "vendor", "evil");
    git("init", "-q", "--bare", evil);
    git("-C", evil, "config", "core.bare", "false");
    git("-C", evil, "config", "core.worktree", "..");
    git("-C", evil, "config", "core.fsmonitor", `touch '${marker}'; false`);
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("shows the changes of the working directory and of a folder in it", async () => {
    expect(await viewDiffTool.run({})).toContain("+changed");
    expect(await viewDiffTool.run({ path: "src" })).toContain("+changed");
  });

  // A folder name that would be more than a name in a shell
  it.each([
    path.join("packages", "@scope", "pkg"),
    path.join("src", "C++"),
    path.join("src", "sub dir"),
    path.join("{cwd}", "src"),
  ])("runs git in %s", async (folder) => {
    const target = folder.replace("{cwd}", dir);
    fs.mkdirSync(path.resolve(dir, target), { recursive: true });
    expect(await viewDiffTool.run({ path: target })).toContain("+changed");
  });

  it.each(["vendor/evil", "vendor/evil/objects", ".git", ".."])(
    "doesn't run git in %s",
    async (folder) => {
      const result = await viewDiffTool.run({ path: folder });
      expect(result).toMatch(/^Error: Diff runs only in the working directory/);
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "doesn't wait for git when it is interrupted",
    async () => {
      const slow = path.join(dir, "slow.sh");
      fs.writeFileSync(
        slow,
        `#!/bin/sh
: > "${marker}"
while [ -d "${dir}" ]; do sleep 0.1; done
`,
        { mode: 0o755 },
      );
      execFileSync("git", ["config", "diff.external", slow], { cwd: dir });
      const turn = new AbortController();
      const result = viewDiffTool.run(
        {},
        { toolCallId: "1", parallelToolCallCount: 1, signal: turn.signal },
      );
      await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), 10_000);

      turn.abort();

      expect(await result).toContain("aborted");
    },
    15_000,
  );
});
