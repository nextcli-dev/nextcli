import fs from "node:fs";

import ignore from "ignore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IDE } from "..";
import { loadCodebaseRules } from "../config/markdown/loadCodebaseRules";
import { getGlobalContinueIgnorePath } from "../util/paths";
import { joinPathsToUri } from "../util/uri";
import { defaultIgnoreFileAndDir } from "./ignore";
import { walkDir, walkDirCache, walkDirs } from "./walkDir";

const FILE = 1;
const DIR = 2;

/**
 * An IDE over an in-memory tree. Listing a dir in `unreadable` throws, like
 * a virtual filesystem (e.g. SAP ABAP adt://) that types an object as a
 * directory but refuses to list it.
 */
function createIde(
  tree: Record<string, [string, number][]>,
  unreadable: string[] = [],
) {
  const listDir = vi.fn(async (dir: string) => {
    if (unreadable.includes(dir)) {
      const error = new Error(`Operation not supported for object ${dir}`);
      error.name = "FileSystemError";
      throw error;
    }
    return tree[dir] ?? [];
  });
  const ide = {
    getWorkspaceDirs: async () =>
      Object.keys(tree).filter((dir) => !dir.slice(8).includes("/")),
    listDir,
    readFile: async () => "Always answer in English.",
    fileExists: async () => false,
  } as unknown as IDE;
  return { ide, listDir };
}

const TREE: Record<string, [string, number][]> = {
  "file:///proj": [
    ["rules.md", FILE],
    ["src", DIR],
  ],
  "file:///proj/src": [["a.ts", FILE]],
  "adt://sys": [
    ["ENHC", DIR],
    ["README.txt", FILE],
  ],
  "adt://sys/ENHC": [
    ["XF ZEH_FBRA", DIR],
    ["ok.abap", FILE],
  ],
};
// Built the way the walker builds child uris (the space gets encoded)
const BROKEN = joinPathsToUri("adt://sys/ENHC", "XF ZEH_FBRA");

describe("walkDir with directories that can't be listed", () => {
  beforeEach(() => {
    walkDirCache.invalidate();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("skips an unreadable subdirectory and keeps its siblings", async () => {
    const { ide, listDir } = createIde(TREE, [BROKEN]);
    const files = await walkDir("adt://sys", ide);
    expect(listDir).toHaveBeenCalledWith(BROKEN);
    expect(files.sort()).toEqual([
      "adt://sys/ENHC/ok.abap",
      "adt://sys/README.txt",
    ]);
  });

  it("still fails when the directory asked for can't be listed", async () => {
    const { ide } = createIde(TREE, ["adt://sys"]);
    await expect(walkDir("adt://sys", ide)).rejects.toThrow(
      "Operation not supported",
    );
  });

  it("keeps the other workspace folders when one can't be listed", async () => {
    const { ide } = createIde(TREE, ["adt://sys"]);
    const files = await walkDirs(ide);
    expect(files.sort()).toEqual([
      "file:///proj/rules.md",
      "file:///proj/src/a.ts",
    ]);
  });

  it("doesn't cache a failed listing", async () => {
    const { ide, listDir } = createIde(TREE, [BROKEN]);
    await walkDir("adt://sys", ide);
    await walkDir("adt://sys", ide);
    const brokenCalls = listDir.mock.calls.filter(([dir]) => dir === BROKEN);
    expect(brokenCalls).toHaveLength(2);
  });
});

describe("walkDir with ignore files that can't be read", () => {
  beforeEach(() => {
    walkDirCache.invalidate();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("skips the directory instead of walking it with only the defaults", async () => {
    const { ide } = createIde({
      "file:///proj": [
        ["top.ts", FILE],
        ["sub", DIR],
      ],
      "file:///proj/sub": [
        [".gitignore", FILE],
        ["secret.ts", FILE],
      ],
    });
    (ide as any).readFile = async (uri: string) => {
      if (uri === "file:///proj/sub/.gitignore") {
        throw new Error("Operation not supported");
      }
      return "";
    };
    expect(await walkDir("file:///proj", ide)).toEqual(["file:///proj/top.ts"]);
  });
});

/** An IDE over files given by path and content; directories are implied */
function createFilesIde(files: Record<string, string>) {
  const root = "file:///proj";
  const tree: Record<string, [string, number][]> = { [root]: [] };
  for (const filePath of Object.keys(files)) {
    const parts = filePath.split("/");
    let dir = root;
    parts.forEach((name, i) => {
      const isFile = i === parts.length - 1;
      if (!tree[dir].some(([entry]) => entry === name)) {
        tree[dir].push([name, isFile ? FILE : DIR]);
      }
      dir = `${dir}/${name}`;
      if (!isFile) {
        tree[dir] ??= [];
      }
    });
  }
  const ide = {
    getWorkspaceDirs: async () => [root],
    listDir: async (dir: string) => tree[dir] ?? [],
    readFile: async (uri: string) => files[uri.slice(root.length + 1)] ?? "",
    fileExists: async () => false,
  } as unknown as IDE;
  return { ide, root };
}

async function walkRelative(files: Record<string, string>, options = {}) {
  const { ide, root } = createFilesIde(files);
  const uris = await walkDir(root, ide, options);
  return uris.map((uri) => uri.slice(root.length + 1)).sort();
}

describe("walkDir default and global ignores below the top level", () => {
  const globalIgnorePath = getGlobalContinueIgnorePath();

  beforeEach(() => {
    walkDirCache.invalidate();
  });

  afterEach(() => {
    fs.writeFileSync(globalIgnorePath, "");
  });

  it("applies the defaults at every depth and keeps the other files", async () => {
    const files = await walkRelative({
      "a/b/c/main.ts": "",
      "a/b/c/.env": "",
      "a/b/c/node_modules/pkg/index.js": "",
      "a/b/dist/bundle.js": "",
      "a/b/c/keys/id.txt": "",
      "a/b/tmp/secrets/token.txt": "",
      "a/b/c/image.png": "",
      "a/b/README.md": "",
    });
    expect(files).toEqual(["a/b/README.md", "a/b/c/main.ts"]);
  });

  it("applies a global pattern with a slash below every level", async () => {
    fs.writeFileSync(globalIgnorePath, "logs/archive/\n");
    const files = await walkRelative({
      "logs/archive/old.txt": "",
      "a/b/logs/archive/old.txt": "",
      "a/b/logs/today.txt": "",
      "a/archive/kept.txt": "",
    });
    expect(files).toEqual(["a/archive/kept.txt", "a/b/logs/today.txt"]);
  });

  it("honors a global negation at every depth", async () => {
    fs.writeFileSync(globalIgnorePath, "*.txt\n!keep.txt\n");
    const files = await walkRelative({
      "keep.txt": "",
      "drop.txt": "",
      "a/b/keep.txt": "",
      "a/b/drop.txt": "",
      "a/b/code.ts": "",
    });
    expect(files).toEqual(["a/b/code.ts", "a/b/keep.txt", "keep.txt"]);
  });

  it("honors a global negation that names a path", async () => {
    fs.writeFileSync(globalIgnorePath, "*.trace\n!/keep.trace\n");
    const files = await walkRelative({
      "keep.trace": "",
      "drop.trace": "",
      "a/keep.trace": "",
      "a/code.ts": "",
    });
    expect(files).toEqual(["a/code.ts", "keep.trace"]);
  });

  it("keeps nested .gitignore negations working under the defaults", async () => {
    const files = await walkRelative({
      "sub/.gitignore": "*.trace\n!important.trace\n",
      "sub/deep/er/important.trace": "",
      "sub/deep/er/noise.trace": "",
      "sub/deep/er/build/out.js": "",
      "sub/deep/er/app.ts": "",
    });
    expect(files).toEqual([
      "sub/deep/er/app.ts",
      "sub/deep/er/important.trace",
    ]);
  });

  it("doesn't reuse another walk's ignores from the cache", async () => {
    const { ide, root } = createFilesIde({
      "node_modules/pkg/index.js": "",
      "src/app.ts": "",
    });
    const everything = await walkDir(root, ide, {
      overrideDefaultIgnores: ignore(),
    });
    expect(everything).toContain(`${root}/node_modules/pkg/index.js`);

    const files = await walkDir(root, ide);
    expect(files).toEqual([`${root}/src/app.ts`]);
  });

  it("drops the shared default ignores on invalidate", async () => {
    await walkRelative({ "src/app.ts": "" });
    expect(walkDirCache.defaultIgnores.has(defaultIgnoreFileAndDir)).toBe(true);

    walkDirCache.invalidate();
    expect(walkDirCache.defaultIgnores.has(defaultIgnoreFileAndDir)).toBe(
      false,
    );
  });
});

describe("loadCodebaseRules (continuedev/continue#13304)", () => {
  beforeEach(() => {
    walkDirCache.invalidate();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("loads rules.md from other folders when one has an unreadable dir", async () => {
    const { ide } = createIde(TREE, [BROKEN]);
    const { rules, errors } = await loadCodebaseRules(ide);
    expect(errors).toEqual([]);
    expect(rules.map((rule) => rule.sourceFile)).toEqual([
      "file:///proj/rules.md",
    ]);
  });
});
