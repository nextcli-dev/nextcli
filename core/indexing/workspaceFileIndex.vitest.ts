import { beforeEach, describe, expect, it, vi } from "vitest";

import type { IDE } from "..";
import { walkDirCache } from "./walkDir";
import { WorkspaceFileIndex } from "./workspaceFileIndex";

const FILE = 1;
const DIR = 2;

/**
 * An IDE over files given by path under each root; directories are implied.
 * `files` can change between listings. After `hold()`, a listing reads the
 * directory, resolves `started` and waits for `release()`.
 */
function createIde(roots: Record<string, string[]>) {
  const files = { ...roots };
  let gate: Promise<void> | undefined;
  let onList: (() => void) | undefined;
  const ide = {
    getWorkspaceDirs: async () => Object.keys(files),
    listDir: async (dir: string) => {
      const snapshot = Object.entries(files).map(
        ([root, paths]) => [root, [...paths]] as const,
      );
      onList?.();
      await gate;
      const entries = new Map<string, number>();
      for (const [root, paths] of snapshot) {
        for (const path of paths) {
          const uri = `${root}/${path}`;
          if (uri.startsWith(`${dir}/`)) {
            const [name, ...rest] = uri.slice(dir.length + 1).split("/");
            entries.set(name, rest.length ? DIR : FILE);
          }
        }
      }
      return [...entries];
    },
    readFile: async (uri: string) =>
      uri.endsWith("/.gitignore") ? "generated/\n" : "",
    fileExists: async () => false,
  } as unknown as IDE;
  return {
    ide,
    files,
    hold() {
      let open!: () => void;
      gate = new Promise((resolve) => (open = resolve));
      const started = new Promise<void>((resolve) => (onList = resolve));
      const release = () => {
        gate = undefined;
        onList = undefined;
        open();
      };
      return { started, release };
    },
  };
}

async function readyIndex(paths: string[], root = "file:///repo") {
  const setup = createIde({ [root]: paths });
  const index = new WorkspaceFileIndex(setup.ide);
  await index.refresh();
  return { ...setup, index };
}

function descriptions(index: WorkspaceFileIndex, query: string, open = []) {
  return index.search(query, 70, open).items.map((item) => item.description);
}

// Paths from this repository, where an older ranking buried AGENTS.md
const PATHS = [
  "AGENTS.md",
  "README.md",
  "package.json",
  "extensions/cli/AGENTS.md",
  "extensions/cli/src/subagent/get-agents.ts",
  "extensions/cli/src/services/AgentFileService.ts",
  "extensions/cli/src/stream/agentLoopLimits.ts",
  "gui/src/components/BackgroundMode/AgentsList.tsx",
  "gui/src/util/cn.ts",
  "gui/README.md",
  "core/util/ca.ts",
  "core/tools/definitions/ls.ts",
  "packages/config-yaml/src/markdown/agentFiles.ts",
  "packages/config-yaml/src/markdown/agentFiles.test.ts",
  "packages/llm-info/src/providers/os.ts",
  "packages/fetch/package.json",
  "packages/fetch/src/index.ts",
  "docs/agents/overview.md",
];

describe("WorkspaceFileIndex", () => {
  beforeEach(() => {
    walkDirCache.invalidate();
  });

  it("finds files anywhere in a workspace with more than 10,000 files", async () => {
    const generated = Array.from(
      { length: 10_050 },
      (_, i) => `src/gen/part${Math.floor(i / 100)}/file${i}.ts`,
    );
    const { index } = await readyIndex([
      "release-plans/comparison-to-competitors.md",
      ...generated,
      "zz/a/b/c/deepest.ts",
    ]);

    expect(descriptions(index, "comparison")[0]).toBe(
      "release-plans/comparison-to-competitors.md",
    );
    expect(descriptions(index, "deepest")).toEqual(["zz/a/b/c/deepest.ts"]);
    expect(descriptions(index, "file10049")).toEqual([
      "src/gen/part100/file10049.ts",
    ]);
  });

  it.each(["agents", "AGENTS", "agents.md", "AGENTS.md", "agentsmd"])(
    "puts an AGENTS.md first for %j",
    async (query) => {
      const { index } = await readyIndex(PATHS);
      expect(descriptions(index, query).slice(0, 2)).toEqual([
        "AGENTS.md",
        "extensions/cli/AGENTS.md",
      ]);
    },
  );

  it("ranks names that start with the query by length", async () => {
    const { index } = await readyIndex(PATHS);
    const results = descriptions(index, "agent");
    expect(results[0]).toBe("AGENTS.md");
    expect(results.indexOf("AGENTS.md")).toBeLessThan(
      results.indexOf("packages/config-yaml/src/markdown/agentFiles.ts"),
    );
  });

  it("matches a camelCase word inside the name", async () => {
    const { index } = await readyIndex(PATHS);
    expect(descriptions(index, "list")[0]).toBe(
      "gui/src/components/BackgroundMode/AgentsList.tsx",
    );
  });

  it("finds a file by a folder in its path", async () => {
    const { index } = await readyIndex(PATHS);
    expect(descriptions(index, "config-yaml/src").sort()).toEqual([
      "packages/config-yaml/src/markdown/agentFiles.test.ts",
      "packages/config-yaml/src/markdown/agentFiles.ts",
    ]);
  });

  it("finds a file by its name's letters in order, after names that contain the query", async () => {
    const { index } = await readyIndex([
      ...PATHS,
      "gui/src/components/mainInput/AtMentionDropdown/index.tsx",
      "gui/src/components/AtMentionDropdown.tsx",
    ]);
    expect(descriptions(index, "atmndrp")[0]).toBe(
      "gui/src/components/AtMentionDropdown.tsx",
    );

    const results = descriptions(index, "agfi");
    expect(results.slice(0, 2).sort()).toEqual([
      "packages/config-yaml/src/markdown/agentFiles.test.ts",
      "packages/config-yaml/src/markdown/agentFiles.ts",
    ]);
    // AgentFileService has the letters in order but doesn't contain "agfi"
    expect(results).toContain(
      "extensions/cli/src/services/AgentFileService.ts",
    );
    expect(descriptions(index, "zzqx")).toEqual([]);
  });

  it("puts an open file first among equally good matches only", async () => {
    const { index } = await readyIndex(PATHS);
    const open = (path: string) => [`file:///repo/${path}`];
    expect(
      index.search("agents", 70, open("extensions/cli/AGENTS.md")).items[0]
        .description,
    ).toBe("extensions/cli/AGENTS.md");

    const worse = index
      .search("agents", 70, open("extensions/cli/src/subagent/get-agents.ts"))
      .items.map((item) => item.description);
    expect(worse.slice(0, 2)).toEqual([
      "AGENTS.md",
      "extensions/cli/AGENTS.md",
    ]);
  });

  it("lists open files, then the shallowest, before anything is typed", async () => {
    const { index } = await readyIndex(PATHS);
    const items = index.search("", 4, [
      "file:///repo/packages/fetch/src/index.ts",
    ]).items;
    expect(items.map((item) => item.description)).toEqual([
      "packages/fetch/src/index.ts",
      "AGENTS.md",
      "package.json",
      "README.md",
    ]);
  });

  it("returns items the @ dropdown can add: uri, name and path", async () => {
    const { index } = await readyIndex(PATHS);
    expect(index.search("overview", 70, []).items).toEqual([
      {
        id: "file:///repo/docs/agents/overview.md",
        title: "overview.md",
        description: "docs/agents/overview.md",
      },
    ]);
  });

  it("starts paths with the folder's name in a workspace with several folders", async () => {
    const { ide } = createIde({
      "file:///work/app": ["src/main.ts"],
      "file:///work/lib": ["src/main.ts"],
    });
    const index = new WorkspaceFileIndex(ide);
    await index.refresh();
    expect(descriptions(index, "main").sort()).toEqual([
      "app/src/main.ts",
      "lib/src/main.ts",
    ]);
  });

  it("leaves out ignored and sensitive files and keeps their neighbors", async () => {
    const { index } = await readyIndex([
      ".gitignore",
      "src/app.ts",
      "src/.env",
      "src/generated/app.gen.ts",
      "node_modules/app/index.js",
      "src/keys/app.pem",
    ]);
    expect(descriptions(index, "app")).toEqual(["src/app.ts"]);
    expect(descriptions(index, ".env")).toEqual([]);
  });

  it("reports indexing until the first listing is done", async () => {
    const { ide, hold } = createIde({ "file:///repo": ["src/app.ts"] });
    const { release } = hold();
    const index = new WorkspaceFileIndex(ide);
    const listing = index.refresh();

    expect(index.search("app", 70, [])).toEqual({ items: [], indexing: true });
    release();
    await listing;
    expect(index.search("app", 70, [])).toEqual({
      items: [
        {
          id: "file:///repo/src/app.ts",
          title: "app.ts",
          description: "src/app.ts",
        },
      ],
      indexing: false,
    });
  });

  it("lists the files on the first search when nothing started a listing", async () => {
    const { ide } = createIde({ "file:///repo": ["src/app.ts"] });
    const index = new WorkspaceFileIndex(ide);

    expect(index.search("app", 70, []).indexing).toBe(true);
    await index.refresh();
    expect(descriptions(index, "app")).toEqual(["src/app.ts"]);
  });

  it("keeps answering from the old list while a refresh runs", async () => {
    const { index, files, hold } = await readyIndex(["src/app.ts"]);
    files["file:///repo"] = ["src/app.ts", "src/added.ts"];
    walkDirCache.invalidate();
    const { started, release } = hold();
    const listing = index.refresh();
    await started;

    expect(descriptions(index, "added")).toEqual([]);
    expect(descriptions(index, "app")).toEqual(["src/app.ts"]);
    release();
    await listing;
    expect(descriptions(index, "added")).toEqual(["src/added.ts"]);
  });

  it("lists once more when a refresh is asked for while one runs", async () => {
    const { index, files, hold } = await readyIndex(["src/app.ts"]);
    walkDirCache.invalidate();
    const { started, release } = hold();
    const first = index.refresh();
    await started;
    // Created after the running listing read the folder it's in
    files["file:///repo"] = ["src/app.ts", "late.ts"];
    walkDirCache.invalidate();
    const second = index.refresh();

    expect(second).toBe(first);
    release();
    await second;
    expect(descriptions(index, "late")).toEqual(["late.ts"]);
  });

  it("waits for the first listing before searching when asked to", async () => {
    const setup = createIde({ "file:///repo": ["src/app.ts"] });
    const { started, release } = setup.hold();
    const index = new WorkspaceFileIndex(setup.ide);
    void index.refresh();
    await started;

    const answer = index.firstListing().then(() => index.search("app", 70, []));
    release();
    expect(await answer).toEqual({
      items: [
        {
          id: "file:///repo/src/app.ts",
          title: "app.ts",
          description: "src/app.ts",
        },
      ],
      indexing: false,
    });
  });

  it("lists once for changes reported within a second of each other", async () => {
    vi.useFakeTimers();
    try {
      const index = new WorkspaceFileIndex(createIde({}).ide);
      const refresh = vi.spyOn(index, "refresh").mockResolvedValue();
      // The editor's event, then the file watcher's for the same file
      index.refreshSoon();
      vi.advanceTimersByTime(600);
      index.refreshSoon();
      vi.advanceTimersByTime(999);
      expect(refresh).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists five seconds after the first of changes that keep coming", async () => {
    vi.useFakeTimers();
    try {
      const index = new WorkspaceFileIndex(createIde({}).ide);
      const refresh = vi.spyOn(index, "refresh").mockResolvedValue();
      for (let elapsed = 0; elapsed < 4500; elapsed += 500) {
        index.refreshSoon();
        vi.advanceTimersByTime(500);
      }
      index.refreshSoon();
      vi.advanceTimersByTime(499);
      expect(refresh).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the last list when a refresh fails", async () => {
    const { ide, index } = await readyIndex(["src/app.ts"]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    ide.getWorkspaceDirs = async () => {
      throw new Error("Extension host restarting");
    };
    await index.refresh();
    expect(descriptions(index, "app")).toEqual(["src/app.ts"]);
  });
});
