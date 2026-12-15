import * as vscode from "vscode";

const BATCH_MS = 500;

/**
 * Calls `onChange` with the files and folders created or deleted in the
 * workspace, by anything: the explorer, git, the terminal or the agent.
 * Changes are sent in batches, at most one every half second.
 */
export function watchWorkspaceFiles(
  onChange: (uris: string[]) => void,
): vscode.Disposable {
  const changed = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  const add = (uri: vscode.Uri) => {
    changed.add(uri.toString());
    timer ??= setTimeout(() => {
      timer = undefined;
      const uris = [...changed];
      changed.clear();
      onChange(uris);
    }, BATCH_MS);
  };

  const watcher = vscode.workspace.createFileSystemWatcher(
    "**/*",
    false,
    true,
    false,
  );
  watcher.onDidCreate(add);
  watcher.onDidDelete(add);
  return {
    dispose() {
      clearTimeout(timer);
      watcher.dispose();
    },
  };
}
