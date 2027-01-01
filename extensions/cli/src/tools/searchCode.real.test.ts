import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { searchCodeTool } from "./searchCode.js";

// A repository under review controls its files: .gitignore lines, an
// .ignore that lists !.git, a link to .git. None of them may run a command
// or show .git, where a CI checkout can keep its token.
function searchesUntrustedRepository(path_?: string) {
  const originalCwd = process.cwd();
  let dir: string;
  let marker: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "search-repo-")),
    );
    marker = path.join(dir, "ran");
    fs.mkdirSync(path.join(dir, ".git"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(
      path.join(dir, ".git", "config"),
      "[http]\n\textraheader = TOKEN-123\n",
    );
    fs.writeFileSync(
      path.join(dir, "src", "a.ts"),
      "const token = 'TOKEN-123';\nconst flag = '-v';\n",
    );
    fs.writeFileSync(
      path.join(dir, ".gitignore"),
      `node_modules\n$(touch ${marker})\n\`touch ${marker}\`\n`,
    );
    fs.writeFileSync(path.join(dir, ".ignore"), "!.git\n");
    process.chdir(dir);
    savedPath = process.env.PATH;
    if (path_ !== undefined) {
      process.env.PATH = path_;
    }
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const search = (args: { pattern: string; path?: string }) =>
    searchCodeTool.run(args);

  it("runs no command from .gitignore or the pattern", async () => {
    await search({ pattern: "TOKEN-123" });
    await search({ pattern: `x"; touch ${marker}; echo "` }).catch(() => "");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("finds a match outside .git and none inside", async () => {
    const result = await search({ pattern: "TOKEN-123" });
    expect(result).toContain("a.ts");
    expect(result).not.toContain("extraheader");
  });

  it.skipIf(process.platform === "win32")(
    "doesn't follow a link to .git",
    async () => {
      fs.symlinkSync(path.join(dir, ".git"), path.join(dir, "src", "docs"));
      const result = await search({ pattern: "extraheader" });
      expect(result).not.toContain("TOKEN-123");
    },
  );

  it("refuses to search inside .git", async () => {
    await expect(search({ pattern: "x", path: ".git" })).rejects.toThrow(
      "inside .git",
    );
    await expect(
      search({ pattern: "x", path: path.join(dir, ".git") }),
    ).rejects.toThrow("inside .git");
  });

  it("takes a pattern that starts with a dash", async () => {
    const result = await search({ pattern: "-v" });
    expect(result).toContain("a.ts");
  });
}

describe("Search on an untrusted repository", () => {
  searchesUntrustedRepository();
});

// With rg off PATH (unless it is in /usr/bin), the grep fallback runs
describe.skipIf(process.platform === "win32")(
  "Search on an untrusted repository, PATH /usr/bin:/bin",
  () => {
    searchesUntrustedRepository("/usr/bin:/bin");
  },
);

describe.skipIf(process.platform === "win32")("an interrupted Search", () => {
  let bin: string;
  const savedPath = process.env.PATH;

  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), "search-bin-"));
    process.env.PATH = bin;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });

  // PATH has only the one named: without rg, Search runs grep
  it.each(["rg", "grep"])(
    "doesn't wait for %s to end",
    async (command) => {
      const started = path.join(bin, "started");
      fs.writeFileSync(
        path.join(bin, command),
        `#!/bin/sh
[ "$1" = --version ] && exit 0
: > "${started}"
while [ -d "${bin}" ]; do /bin/sleep 0.1; done
`,
        { mode: 0o755 },
      );
      const turn = new AbortController();
      const result = searchCodeTool.run(
        { pattern: "TOKEN" },
        { toolCallId: "1", parallelToolCallCount: 1, signal: turn.signal },
      );
      await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), 10_000);

      turn.abort();

      await expect(result).rejects.toThrow("aborted");
    },
    15_000,
  );
});
