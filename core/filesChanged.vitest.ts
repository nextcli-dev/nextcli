import { beforeEach, describe, expect, it, vi } from "vitest";

import { GitDiffCache } from "./autocomplete/snippets/gitDiffCache";
import { walkDirCache } from "./indexing/walkDir";
import type { Message } from "./protocol/messenger";
import { Logger } from "./util/Logger";

// handleFilesChanged with only the collaborators it touches. The method is
// borrowed onto a stub so the test doesn't construct the whole Core ( messenger,
// config loading, indexing startup).
import { Core } from "./core";

function makeCoreStub({ disableIndexing = false } = {}) {
  const refreshCodebaseIndexFiles = vi.fn(async () => {});
  const invoke = vi.fn();
  const stub = {
    ide: {
      getWorkspaceDirs: vi.fn(async () => ["file:///workspace"]),
      listDir: vi.fn(async () => []),
      showToast: vi.fn(),
    },
    configHandler: {
      currentProfile: undefined,
      loadConfig: vi.fn(async () => ({
        config: { disableIndexing },
      })),
      reloadConfig: vi.fn(async () => {}),
    },
    globalContext: { get: vi.fn(() => false), update: vi.fn() },
    codeBaseIndexer: { refreshCodebaseIndexFiles },
    invoke,
  };
  const handle = (Core.prototype as any).handleFilesChanged.bind(stub);
  return { stub, handle, refreshCodebaseIndexFiles, invoke };
}

describe("handleFilesChanged walk-cache invalidation", () => {
  let invalidate: ReturnType<typeof vi.spyOn>;
  let diffInvalidate: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    invalidate = vi.spyOn(walkDirCache, "invalidate");
    diffInvalidate = vi
      .spyOn(
        GitDiffCache.getInstance(async () => []),
        "invalidate",
      )
      .mockImplementation(() => {});
  });

  it("a plain source-file save does not clear the walk cache", async () => {
    const { handle, refreshCodebaseIndexFiles } = makeCoreStub();

    await handle({
      data: { uris: ["file:///workspace/src/a.ts"] },
    } as Message<{ uris?: string[] }>);

    expect(invalidate).not.toHaveBeenCalled();
    // The git diff cache still refreshes, and the file is re-indexed
    expect(diffInvalidate).toHaveBeenCalled();
    expect(refreshCodebaseIndexFiles).toHaveBeenCalledWith([
      "file:///workspace/src/a.ts",
    ]);
  });

  it.each([
    [".gitignore", false],
    [".continueignore", false],
    [".gitignore", true],
    [".continueignore", true],
  ])(
    "a %s save clears the walk cache and forces a re-index (indexing off: %s)",
    async (ignoreFile, disableIndexing) => {
      const { handle, invoke, refreshCodebaseIndexFiles } = makeCoreStub({
        disableIndexing,
      });

      await handle({
        data: { uris: [`file:///workspace/${ignoreFile}`] },
      } as Message<{ uris?: string[] }>);

      // Here: the stub's invoke doesn't run the re-index handler
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith("index/forceReIndex", {
        shouldClearIndexes: true,
      });
      expect(refreshCodebaseIndexFiles).not.toHaveBeenCalled();
    },
  );
});

describe("handleWorkspaceFilesChanged", () => {
  let invalidate: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    invalidate = vi.spyOn(walkDirCache, "invalidate");
  });

  function setup() {
    const stub = {
      ide: {
        getWorkspaceDirs: vi.fn(async () => ["file:///workspace"]),
        listDir: vi.fn(async (_dir: string): Promise<[string, number][]> => []),
        readFile: vi.fn(async () => ""),
      },
      fileIndex: { refreshSoon: vi.fn() },
      allIgnored: (Core.prototype as any).allIgnored,
    };
    const handle = (Core.prototype as any).handleWorkspaceFilesChanged.bind(
      stub,
    );
    return {
      stub,
      changed: (uris: string[]) =>
        handle({ data: { uris } } as Message<{ uris: string[] }>),
    };
  }

  it("lists the workspace again when a created file isn't ignored", async () => {
    const { stub, changed } = setup();
    await changed([
      "file:///workspace/node_modules/pkg/index.js",
      "file:///workspace/src/new.ts",
    ]);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(stub.fileIndex.refreshSoon).toHaveBeenCalledTimes(1);
  });

  it("does nothing when every file is ignored, like build output", async () => {
    const { stub, changed } = setup();
    await changed([
      "file:///workspace/node_modules/pkg/index.js",
      "file:///workspace/dist/bundle.js",
      "file:///workspace/src/.env",
    ]);
    expect(invalidate).not.toHaveBeenCalled();
    expect(stub.fileIndex.refreshSoon).not.toHaveBeenCalled();
  });

  const buildOutput = Array.from({ length: 300 }, (_, i) =>
    i % 2
      ? `file:///workspace/dist/js/${i}.js`
      : `file:///workspace/dist/css/${i}.css`,
  );

  it("checks each folder of build output once, not each file", async () => {
    const { stub, changed } = setup();
    await changed(buildOutput);
    // dist/js and dist/css: each lists itself and the root
    expect(stub.ide.listDir).toHaveBeenCalledTimes(4);
    expect(stub.fileIndex.refreshSoon).not.toHaveBeenCalled();
  });

  it("lists again when build output comes with a file that isn't ignored", async () => {
    const { stub, changed } = setup();
    await changed([...buildOutput, "file:///workspace/src/generated.ts"]);
    expect(stub.fileIndex.refreshSoon).toHaveBeenCalledTimes(1);
  });

  it("lists again without checking further after 50 checks", async () => {
    const { stub, changed } = setup();
    await changed(
      Array.from({ length: 60 }, (_, i) => `file:///workspace/${i}.log`),
    );
    // 50 checks: the root, which needs no listing, and 49 files
    expect(stub.ide.listDir).toHaveBeenCalledTimes(49);
    expect(stub.fileIndex.refreshSoon).toHaveBeenCalledTimes(1);
  });

  it("lists again when a file can't be checked", async () => {
    vi.spyOn(Logger, "warn").mockImplementation(() => {});
    const { stub, changed } = setup();
    await changed(["not a uri"]);
    expect(stub.fileIndex.refreshSoon).toHaveBeenCalledTimes(1);
  });

  it("lists again when a deleted file's folder is gone too", async () => {
    vi.spyOn(Logger, "warn").mockImplementation(() => {});
    const { stub, changed } = setup();
    stub.ide.listDir.mockImplementation(async (dir: string) => {
      if (dir === "file:///workspace/old") {
        throw new Error(`ENOENT: ${dir}`);
      }
      return [];
    });
    await changed(["file:///workspace/old/a.ts"]);
    expect(stub.fileIndex.refreshSoon).toHaveBeenCalledTimes(1);
  });
});
