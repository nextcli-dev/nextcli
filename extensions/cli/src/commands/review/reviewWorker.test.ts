import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkToolPermission } from "../../permissions/permissionChecker.js";
import { ToolPermissionService } from "../../services/ToolPermissionService.js";

import {
  loadLocalAgentInstructions,
  workerPermissionOverrides,
} from "./reviewWorker.js";

describe("loadLocalAgentInstructions", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A check file in a real folder */
  function check(content: string): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-check-"));
    const file = path.join(dir, "security-review.md");
    fs.writeFileSync(file, content);
    return file;
  }

  it("gives the model the instructions without the frontmatter", () => {
    // name and paths choose the check; they aren't instructions
    const file = check(
      '---\nname: Security Review\npaths:\n  - "core/**"\n---\n\nFlag secrets in the changed lines.',
    );

    expect(loadLocalAgentInstructions(file)).toBe(
      "Flag secrets in the changed lines.",
    );
  });

  it("keeps a file without frontmatter as it is", () => {
    expect(loadLocalAgentInstructions(check("Review the changed lines."))).toBe(
      "Review the changed lines.",
    );
  });
});

describe("workerPermissionOverrides", () => {
  const originalCwd = process.cwd();
  let worktree: string;
  let outside: string;

  beforeEach(() => {
    // realpath: on macOS the temp dir is behind a symlink (/var → /private/var)
    worktree = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "cn-review-wt-")),
    );
    outside = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "cn-review-out-")),
    );
    fs.mkdirSync(path.join(worktree, "src"));
    fs.writeFileSync(path.join(worktree, "src", "a.ts"), "a\n");
    // A pull request can add a symlink that leads out of the worktree
    fs.symlinkSync(outside, path.join(worktree, "link"));
    process.chdir(worktree);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  function permission(
    name: string,
    args: Record<string, unknown>,
    options: { exclude?: string[]; readonly?: boolean } = {},
  ) {
    const service = new ToolPermissionService();
    service.initializeSync({
      ...workerPermissionOverrides(options),
      isHeadless: true,
    });
    return checkToolPermission(
      { name, arguments: args },
      service.getPermissions(),
    ).permission;
  }

  it("lets the worker write the files in its worktree", () => {
    expect(permission("Edit", { file_path: "src/a.ts" })).toBe("allow");
    expect(
      permission("Write", {
        filepath: path.join(worktree, "src", "new.ts"),
        content: "x",
      }),
    ).toBe("allow");
  });

  it("refuses a write through a symlink that leads out of the worktree", () => {
    expect(
      permission("Write", { filepath: "link/.bashrc", content: "x" }),
    ).not.toBe("allow");
    expect(
      permission("Write", {
        filepath: path.join(outside, ".bashrc"),
        content: "x",
      }),
    ).not.toBe("allow");
  });

  it("refuses a write to the worktree's .git", () => {
    expect(
      permission("Write", { filepath: ".git", content: "gitdir: evil" }),
    ).not.toBe("allow");
    expect(
      permission("Write", {
        filepath: path.join(worktree, ".git", "config"),
        content: "x",
      }),
    ).not.toBe("allow");
  });

  it("puts the operator's --exclude ahead of its own allow", () => {
    expect(
      permission(
        "Write",
        { filepath: "src/a.ts", content: "x" },
        { exclude: ["Write"] },
      ),
    ).not.toBe("allow");
    expect(
      permission("Edit", { file_path: "src/a.ts" }, { exclude: ["Write"] }),
    ).toBe("allow");
  });

  it("with --readonly writes nothing, even in its worktree", () => {
    const readonly = { readonly: true };
    for (const [name, args] of [
      ["Edit", { file_path: "src/a.ts" }],
      ["MultiEdit", { file_path: "src/a.ts", edits: [] }],
      ["Write", { filepath: "src/new.ts", content: "x" }],
    ] as const) {
      expect(permission(name, args, readonly)).not.toBe("allow");
    }
    expect(permission("Read", { filepath: "src/a.ts" }, readonly)).toBe(
      "allow",
    );
  });
});
