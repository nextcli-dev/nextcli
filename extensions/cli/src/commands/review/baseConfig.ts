import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { isRulePath } from "../../hubLoader.js";

/**
 * What cn review reads from the base commit instead of the working tree: the
 * project's instructions, rules and skills, which become the reviewer's
 * system prompt and tools, and the checks themselves. The change under review
 * must not be able to write them. Paths are from the repository root.
 */
export const BASE_CONFIG_PATHS = [
  "AGENTS.md",
  "AGENT.md",
  "CLAUDE.md",
  "CODEX.md",
  ".continue/rules",
  ".continue/skills",
  ".continue/agents",
  ".continue/checks",
  ".claude/rules",
  ".claude/skills",
  ".claude/checks",
];

const MAX_BUFFER = 64 * 1024 * 1024;

function git(args: string[], cwd: string): Buffer {
  return execFileSync("git", args, {
    cwd,
    maxBuffer: MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Whether `target` is `dir` or inside it */
function isInside(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

/**
 * Writes the base commit's copies of BASE_CONFIG_PATHS to a new temporary
 * directory and returns it. A symlink is kept only if it stays inside that
 * directory; submodules are skipped. Throws when git can't read the commit,
 * so a review never falls back to the working tree's copies. The caller
 * removes the directory.
 */
export function snapshotBaseConfig(
  commit: string,
  cwd: string = process.cwd(),
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-review-base-"));
  try {
    const listing = git(
      [
        "ls-tree",
        "-r",
        "-z",
        "--full-tree",
        commit,
        "--",
        ...BASE_CONFIG_PATHS,
      ],
      cwd,
    ).toString("utf-8");

    const symlinks: Array<{ dest: string; target: string }> = [];
    for (const entry of listing.split("\0")) {
      if (!entry) continue;
      // "<mode> <type> <object>\t<path>"
      const tab = entry.indexOf("\t");
      const [mode, type, object] = entry.slice(0, tab).split(" ");
      const dest = path.join(dir, entry.slice(tab + 1));
      if (type !== "blob" || !isInside(dir, dest)) continue;

      const content = git(["cat-file", "blob", object], cwd);
      if (mode === "120000") {
        symlinks.push({ dest, target: content.toString("utf-8") });
        continue;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
    }

    // After the files, so a link can point at any of them
    for (const { dest, target } of symlinks) {
      const resolved = path.resolve(path.dirname(dest), target);
      if (path.isAbsolute(target) || !isInside(dir, resolved)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try {
        fs.symlinkSync(target, dest);
      } catch {
        // Windows without symlink rights: a copy reads the same
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          fs.copyFileSync(resolved, dest);
        }
      }
    }
    return dir;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * A --rule value as cn review reads it: a relative path to a file the base
 * commit has is that commit's copy, written under `dir` and returned as an
 * absolute path, so the change under review can't rewrite it. Anything else
 * (inline text, an absolute, `~` or `file://` path, a path outside the
 * repository, a path the base commit has no file at) is returned unchanged.
 * Throws when git fails, and for a rule that is a symlink at the base commit.
 */
export function ruleFromBase(
  rule: string,
  commit: string,
  dir: string,
  cwd: string = process.cwd(),
): string {
  const trimmed = rule.trim();
  if (
    !isRulePath(rule) ||
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("file://")
  ) {
    return rule;
  }
  const root = fs.realpathSync(
    git(["rev-parse", "--show-toplevel"], cwd).toString("utf-8").trim(),
  );
  const file = path.resolve(fs.realpathSync(cwd), trimmed);
  const repoPath = path.relative(root, file).split(path.sep).join("/");
  if (!repoPath || !isInside(root, file)) {
    return rule;
  }
  // "<mode> <type> <object>\t<path>", or nothing when the base has no such path
  const entry = git(["ls-tree", "-z", commit, "--", repoPath], root)
    .toString("utf-8")
    .split("\0")[0];
  const [mode, type, object] = entry.slice(0, entry.indexOf("\t")).split(" ");
  if (mode === "120000") {
    throw new Error(
      `--rule ${trimmed} is a symlink in the base commit; name the file it points to`,
    );
  }
  if (type !== "blob") {
    return rule;
  }
  const dest = path.join(dir, "rule-flags", ...repoPath.split("/"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, git(["cat-file", "blob", object], root));
  return dest;
}
