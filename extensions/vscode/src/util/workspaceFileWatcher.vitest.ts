import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (uri: { toString(): string }) => void;

const watcher = vi.hoisted(() => ({
  created: [] as Listener[],
  deleted: [] as Listener[],
  disposed: false,
  args: [] as unknown[],
}));

vi.mock("vscode", () => ({
  workspace: {
    createFileSystemWatcher: (...args: unknown[]) => {
      watcher.args = args;
      return {
        onDidCreate: (listener: Listener) => watcher.created.push(listener),
        onDidDelete: (listener: Listener) => watcher.deleted.push(listener),
        dispose: () => (watcher.disposed = true),
      };
    },
  },
}));

import { watchWorkspaceFiles } from "./workspaceFileWatcher";

const uri = (path: string) => ({ toString: () => `file:///repo/${path}` });
const create = (path: string) => watcher.created.forEach((l) => l(uri(path)));
const remove = (path: string) => watcher.deleted.forEach((l) => l(uri(path)));

describe("watchWorkspaceFiles", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    watcher.created = [];
    watcher.deleted = [];
    watcher.disposed = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("watches every file for creation and deletion, not for edits", () => {
    watchWorkspaceFiles(() => {});
    // glob, ignoreCreateEvents, ignoreChangeEvents, ignoreDeleteEvents
    expect(watcher.args).toEqual(["**/*", false, true, false]);
  });

  it("sends the files created and deleted within half a second as one batch", () => {
    const onChange = vi.fn();
    watchWorkspaceFiles(onChange);

    create("src/a.ts");
    remove("src/old.ts");
    create("src/a.ts");
    vi.advanceTimersByTime(499);
    expect(onChange).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledExactlyOnceWith([
      "file:///repo/src/a.ts",
      "file:///repo/src/old.ts",
    ]);
  });

  it("keeps sending batches while files keep changing", () => {
    const onChange = vi.fn();
    watchWorkspaceFiles(onChange);

    for (let i = 0; i < 6; i++) {
      create(`out/${i}.js`);
      vi.advanceTimersByTime(200);
    }
    // Batches at 500 ms and 1100 ms; a resetting debounce would send none yet
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls.flatMap(([uris]) => uris)).toHaveLength(6);
  });

  it("stops the watcher and drops a pending batch when disposed", () => {
    const onChange = vi.fn();
    const watching = watchWorkspaceFiles(onChange);

    create("src/a.ts");
    watching.dispose();
    vi.advanceTimersByTime(1000);
    expect(onChange).not.toHaveBeenCalled();
    expect(watcher.disposed).toBe(true);
  });
});
