import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { isRulePath } from "../../hubLoader.js";

/**
 * What cn review reads from the base commit instead of the working tree: the
 * project's instructions, rules, skills and subagents, which become the
 * reviewer's system prompt and tools, and the checks themselves. The change under review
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
  ".checks",
  ".claude/rules",
  ".claude/skills",
  ".claude/checks",
  ".claude/agents",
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

/** How many symlinks deep a copy follows links to other places in the repo */
const MAX_LINK_DEPTH = 8;

interface Snapshot {
  commit: string;
  dir: string;
  cwd: string;
}

/** Whether a repository path is one of BASE_CONFIG_PATHS or inside one */
function isConfigPath(repoPath: string): boolean {
  return BASE_CONFIG_PATHS.some(
    (p) => repoPath === p || repoPath.startsWith(`${p}/`),
  );
}

/**
 * Writes the base commit's entries under `from` (repository paths) into the
 * snapshot, each at the repository path `to` gives for it
 */
function copyFromBase(
  snapshot: Snapshot,
  from: string[],
  to: (repoPath: string) => string,
  depth: number,
): void {
  const listing = git(
    ["ls-tree", "-r", "-z", "--full-tree", snapshot.commit, "--", ...from],
    snapshot.cwd,
  ).toString("utf-8");

  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    // "<mode> <type> <object>\t<path>"; submodules are commits, not blobs
    const tab = entry.indexOf("\t");
    const [mode, type, object] = entry.slice(0, tab).split(" ");
    const repoPath = entry.slice(tab + 1);
    const shownAt = to(repoPath);
    const dest = path.join(snapshot.dir, ...shownAt.split("/"));
    if (type !== "blob" || !isInside(snapshot.dir, dest)) continue;

    const content = git(["cat-file", "blob", object], snapshot.cwd);
    if (mode === "120000") {
      copyLink(snapshot, repoPath, shownAt, content.toString("utf-8"), depth);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}

/**
 * A symlink in the base commit: kept as a link when it points to another
 * config path, its target copied from the base commit when it points
 * elsewhere in the repository, and an error when it leads out of the
 * repository, so a review never runs without what it names.
 */
function copyLink(
  snapshot: Snapshot,
  repoPath: string,
  shownAt: string,
  target: string,
  depth: number,
): void {
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(repoPath), target),
  );
  if (
    path.posix.isAbsolute(target) ||
    path.win32.isAbsolute(target) ||
    resolved === ".." ||
    resolved.startsWith("../")
  ) {
    throw new Error(
      `${repoPath} in the base commit is a symlink to ${target}, outside the repository, and cn review doesn't follow it`,
    );
  }
  if (depth >= MAX_LINK_DEPTH) {
    throw new Error(`${repoPath} in the base commit: too many symlinks`);
  }

  const dest = path.join(snapshot.dir, ...shownAt.split("/"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // A link between config paths stays one, as in the repository
  if (depth === 0 && isConfigPath(resolved)) {
    try {
      fs.symlinkSync(target, dest);
      return;
    } catch {
      // Windows without symlink rights: copy it instead
    }
  }
  copyFromBase(
    snapshot,
    [resolved],
    (p) =>
      p === resolved ? shownAt : `${shownAt}/${p.slice(resolved.length + 1)}`,
    depth + 1,
  );
}

/**
 * Writes the base commit's copies of BASE_CONFIG_PATHS to a new temporary
 * directory and returns it. Symlinks are handled by copyLink; submodules are
 * skipped. Throws when git can't read the commit or a symlink leads out of
 * the repository, so a review never falls back to the working tree's copies
 * or runs without what a link names. The caller removes the directory.
 */
export function snapshotBaseConfig(
  commit: string,
  cwd: string = process.cwd(),
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-review-base-"));
  try {
    copyFromBase({ commit, dir, cwd }, BASE_CONFIG_PATHS, (p) => p, 0);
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
  // .native: on Windows, git gives the long path while the working directory
  // can be a short 8.3 name (RUNNER~1), which fs.realpathSync keeps
  const root = fs.realpathSync.native(
    git(["rev-parse", "--show-toplevel"], cwd).toString("utf-8").trim(),
  );
  const file = path.resolve(fs.realpathSync.native(cwd), trimmed);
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
