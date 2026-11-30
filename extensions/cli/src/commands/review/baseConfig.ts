import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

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
