import type { ContextSubmenuItem, IDE } from "..";
import {
  normalizeFileQuery,
  rankFileSearchResults,
} from "../util/fileSearchRanking";
import { findUriInDirs, getUriPathBasename } from "../util/uri";
import { walkDirs } from "./walkDir";

/** Past this many files the index keeps the shallowest ones and logs a warning */
const MAX_INDEXED_FILES = 500_000;

interface IndexedFile extends ContextSubmenuItem {
  /** The description, lowercased */
  path: string;
  /** The description's letters and digits, lowercased */
  normalizedPath: string;
  /** How many parts the description has */
  depth: number;
}

export interface FileSearchResult {
  items: ContextSubmenuItem[];
  /** The workspace's files haven't been listed yet */
  indexing: boolean;
}

function toIndexedFile(uri: string, workspaceDirs: string[]): IndexedFile {
  const { relativePathOrBasename, foundInDir } = findUriInDirs(
    uri,
    workspaceDirs,
  );
  const description =
    workspaceDirs.length > 1 && foundInDir
      ? `${getUriPathBasename(foundInDir)}/${relativePathOrBasename}`
      : relativePathOrBasename;
  const path = description.toLowerCase();
  return {
    id: uri,
    title: description.slice(description.lastIndexOf("/") + 1),
    description,
    path,
    normalizedPath: normalizeFileQuery(path),
    depth: description.split("/").length,
  };
}

function hasLettersInOrder(letters: string, text: string): boolean {
  let from = 0;
  for (const letter of letters) {
    from = text.indexOf(letter, from) + 1;
    if (from === 0) {
      return false;
    }
  }
  return true;
}

/**
 * Every file in the workspace folders that the walker doesn't ignore, kept on
 * the extension host and searched as the user types in the @ Files dropdown.
 * A refresh lists the files again in the background, and searches use the
 * previous list until it's done.
 */
export class WorkspaceFileIndex {
  /** Shallowest first, then by path */
  private files: IndexedFile[] | undefined;
  private building: Promise<void> | undefined;
  private stale = false;

  constructor(private readonly ide: IDE) {}

  /**
   * Lists the files again. A call while a listing runs starts one more after
   * it, and resolves when that one is done.
   */
  refresh(): Promise<void> {
    if (this.building) {
      this.stale = true;
      return this.building;
    }
    this.building = this.rebuild().finally(() => {
      this.building = undefined;
    });
    return this.building;
  }

  private async rebuild() {
    do {
      this.stale = false;
      try {
        const dirs = await this.ide.getWorkspaceDirs();
        const uris = await walkDirs(
          this.ide,
          { source: "workspace file index" },
          dirs,
        );
        const files = uris
          .map((uri) => toIndexedFile(uri, dirs))
          // Two workspace folders with the same name give equal paths
          .sort(
            (a, b) =>
              a.depth - b.depth ||
              (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
          );
        if (files.length > MAX_INDEXED_FILES) {
          console.warn(
            `@ file search covers the ${MAX_INDEXED_FILES} shallowest of ${files.length} files`,
          );
          files.length = MAX_INDEXED_FILES;
        }
        this.files = files;
      } catch (e) {
        console.warn("Failed to list the workspace files for @ search:", e);
      }
    } while (this.stale);
  }

  /**
   * The best `limit` files for the query, ranked by rankFileSearchResults.
   * Files whose name or path contains the query come first, then files whose
   * path has the query's letters in order. With no query: open files, then
   * the shallowest.
   */
  search(
    query: string,
    limit: number,
    openFileUris: string[],
  ): FileSearchResult {
    const files = this.files;
    if (!files) {
      if (!this.building) {
        void this.refresh();
      }
      return { items: [], indexing: true };
    }
    const openFiles = new Set(openFileUris);
    const q = query.trim().toLowerCase();
    if (!q) {
      const open = files.filter((file) => openFiles.has(file.id));
      const rest = files
        .filter((file) => !openFiles.has(file.id))
        .slice(0, limit);
      return {
        items: [...open, ...rest].slice(0, limit).map(toItem),
        indexing: false,
      };
    }

    const nq = normalizeFileQuery(q);
    const matches: (IndexedFile & { score: number })[] = [];
    const inOrder: (IndexedFile & { score: number })[] = [];
    for (const file of files) {
      if (file.path.includes(q) || (nq && file.normalizedPath.includes(nq))) {
        matches.push({ ...file, score: 0 });
      } else if (
        nq &&
        matches.length < limit &&
        hasLettersInOrder(nq, file.normalizedPath)
      ) {
        // Ranked after every file that contains the query, so only needed
        // while there are too few of those. Letters in the name count more
        const inName = hasLettersInOrder(nq, normalizeFileQuery(file.title));
        inOrder.push({ ...file, score: inName ? 1 : 0 });
      }
    }
    const candidates =
      matches.length < limit ? [...matches, ...inOrder] : matches;
    return {
      items: rankFileSearchResults(candidates, query, openFiles)
        .slice(0, limit)
        .map(toItem),
      indexing: false,
    };
  }
}

function toItem({ id, title, description }: IndexedFile): ContextSubmenuItem {
  return { id, title, description };
}
