import ignore, { Ignore } from "ignore";

import type { FileType, IDE } from "..";

import { joinPathsToUri } from "../util/uri";
import { getGlobalContinueIgArray } from "./continueignore";
import {
  DEFAULT_IGNORE_DIRS,
  DEFAULT_IGNORE_FILETYPES,
  defaultIgnoreFileAndDir,
  gitIgArrayFromFile,
} from "./ignore";

export interface WalkerOptions {
  include?: "dirs" | "files" | "both";
  returnRelativeUrisPaths?: boolean;
  source?: string;
  overrideDefaultIgnores?: Ignore;
  recursive?: boolean;
}

type Entry = [string, FileType];

const LIST_DIR_CACHE_TIME = 30_000; // 30 seconds
const IGNORE_FILE_CACHE_TIME = 30_000; // 30 seconds

// helper struct used for the DFS walk
type WalkableEntry = {
  name: string;
  relativeUriPath: string;
  uri: string;
  type: FileType;
  entry: Entry;
};

// helper struct used for the DFS walk
type WalkContext = {
  walkableEntry: WalkableEntry;
  ignoreContexts: IgnoreContext[];
};

type IgnoreContext = {
  ignore: Ignore;
  dirname: string;
};

/**
 * The default and global ignores a walk starts from. A directory without
 * its own .gitignore or .continueignore gets `all` as its context, so an
 * entry is checked against `all` once for each such ancestor.
 *
 * `split` keeps those checks cheap. A pattern with no slash, or only a
 * trailing one, matches a path below any ancestor exactly when it matches
 * the entry's own name, because the walk only reaches an entry whose
 * ancestors all passed it. Such patterns are checked once per entry, on the
 * name; the rest are checked per ancestor as before. Only set when no
 * pattern is a negation, so `all` ignores a path exactly when one part does.
 */
interface DefaultIgnores {
  all: Ignore;
  split?: { byName: Ignore; byPath: Ignore };
}

// Walks share one instance per set of patterns, so a cached ignore context
// can tell which walk's ignores it was built from. The ignore library keeps
// every result it computes, so an instance is replaced when the context
// cache expires and dropped when it's invalidated
function getDefaultIgnores(override: Ignore | undefined): DefaultIgnores {
  const base = override ?? defaultIgnoreFileAndDir;
  const globalPatterns = getGlobalContinueIgArray();
  const key = globalPatterns.join("\n");
  const known = walkDirCache.defaultIgnores.get(base);
  if (
    known &&
    known.globalPatterns === key &&
    known.time > Date.now() - IGNORE_FILE_CACHE_TIME
  ) {
    return known.value;
  }

  const value: DefaultIgnores = {
    all: ignore().add(base).add(globalPatterns),
  };
  // Only the built-in defaults come with a pattern list to split
  if (!override) {
    const patterns = [
      ...DEFAULT_IGNORE_FILETYPES,
      ...DEFAULT_IGNORE_DIRS,
      ...globalPatterns,
    ];
    if (!patterns.some((pattern) => pattern.startsWith("!"))) {
      const matchesName = (pattern: string) => {
        const name = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
        return name !== "" && !name.includes("/");
      };
      value.split = {
        byName: ignore().add(patterns.filter(matchesName)),
        byPath: ignore().add(patterns.filter((p) => !matchesName(p))),
      };
    }
  }
  walkDirCache.defaultIgnores.set(base, {
    globalPatterns: key,
    time: Date.now(),
    value,
  });
  return value;
}

class WalkDirCache {
  dirListCache: Map<
    string,
    {
      time: number;
      entries: Promise<[string, FileType][]>;
    }
  > = new Map();
  dirIgnoreCache: Map<
    string,
    {
      time: number;
      ignore: Promise<Ignore>;
      /** The `DefaultIgnores.all` the context was built on */
      defaults: Ignore;
    }
  > = new Map();
  /** See getDefaultIgnores */
  defaultIgnores = new WeakMap<
    Ignore,
    { globalPatterns: string; time: number; value: DefaultIgnores }
  >();
  /** Drops a failed listing so the next walk asks the IDE again */
  forgetFailedListing(uri: string, failed: Promise<[string, FileType][]>) {
    if (this.dirListCache.get(uri)?.entries === failed) {
      this.dirListCache.delete(uri);
    }
  }
  forgetFailedIgnore(uri: string, failed: Promise<Ignore>) {
    if (this.dirIgnoreCache.get(uri)?.ignore === failed) {
      this.dirIgnoreCache.delete(uri);
    }
  }
  // The super safe approach for now
  invalidate() {
    this.dirListCache.clear();
    this.dirIgnoreCache.clear();
    this.defaultIgnores = new WeakMap();
  }
  // invalidateIgnore(uri: string) {
  //   this.dirIgnoreCache.delete(uri);
  // }
  // invalidateParent(uri: string) {
  //   const splitUri = fileUri.split("/");
  //   splitUri.pop();
  //   const parent = splitUri.join("/");
  //   this.dirListCache.delete(uri);
  // }
}
export const walkDirCache = new WalkDirCache(); // TODO - singleton approach better?

class DFSWalker {
  constructor(
    private readonly uri: string,
    private readonly ide: IDE,
    private readonly options: WalkerOptions,
  ) {}

  // walk is a depth-first search implementation
  public async *walk(): AsyncGenerator<string> {
    const start = Date.now();
    let ignoreFileTime = 0;
    let ignoreTime = 0;
    let listDirTime = 0;
    let dirs = 0;
    let listDirCacheHits = 0;
    let ignoreCacheHits = 0;

    let section = Date.now();
    const defaults = getDefaultIgnores(this.options.overrideDefaultIgnores);
    const defaultAndGlobalIgnores = defaults.all;
    ignoreFileTime += Date.now() - section;

    const rootContext: WalkContext = {
      walkableEntry: {
        name: "",
        relativeUriPath: "",
        uri: this.uri,
        type: 2 as FileType.Directory,
        entry: ["", 2 as FileType.Directory],
      },
      ignoreContexts: [],
    };
    const stack = [rootContext];

    for (let cur = stack.pop(); cur; cur = stack.pop()) {
      // Previous no caching approach:
      // const entries = await this.ide.listDir(cur.walkableEntry.uri);
      // const newIgnore = await getIgnoreContext(
      //   cur.walkableEntry.uri,
      //   entries,
      //   this.ide,
      //   defaultAndGlobalIgnores,
      // );

      // Only directories will be added to the stack
      dirs++;

      section = Date.now();
      const dirUri = cur.walkableEntry.uri;
      let listing: Promise<[string, FileType][]>;
      const cachedListdir = walkDirCache.dirListCache.get(dirUri);
      if (
        cachedListdir &&
        cachedListdir.time > Date.now() - LIST_DIR_CACHE_TIME
      ) {
        listing = cachedListdir.entries;
        listDirCacheHits++;
      } else {
        listing = this.ide.listDir(dirUri);
        walkDirCache.dirListCache.set(dirUri, {
          time: Date.now(),
          entries: listing,
        });
      }
      let entries: [string, FileType][];
      try {
        entries = await listing;
      } catch (e) {
        walkDirCache.forgetFailedListing(dirUri, listing);
        // The directory asked for must be readable; below it, skip what
        // can't be listed (e.g. objects on a virtual filesystem that are
        // typed as directories but refuse listing) and keep walking
        if (cur === rootContext) {
          throw e;
        }
        console.warn(
          `Skipping directory that could not be listed: ${dirUri} (${errorMessage(e)})`,
        );
        continue;
      }
      listDirTime += Date.now() - section;

      section = Date.now();
      let ignoreLoading: Promise<Ignore>;
      const cachedIgnore = walkDirCache.dirIgnoreCache.get(dirUri);
      if (
        cachedIgnore &&
        cachedIgnore.defaults === defaultAndGlobalIgnores &&
        cachedIgnore.time > Date.now() - IGNORE_FILE_CACHE_TIME
      ) {
        ignoreLoading = cachedIgnore.ignore;
        ignoreCacheHits++;
      } else {
        ignoreLoading = getIgnoreContext(
          dirUri,
          entries,
          this.ide,
          defaultAndGlobalIgnores,
        );
        walkDirCache.dirIgnoreCache.set(dirUri, {
          time: Date.now(),
          ignore: ignoreLoading,
          defaults: defaultAndGlobalIgnores,
        });
      }
      let newIgnore: Ignore;
      try {
        newIgnore = await ignoreLoading;
      } catch (e) {
        walkDirCache.forgetFailedIgnore(dirUri, ignoreLoading);
        // Fail closed: without this directory's .gitignore/.continueignore
        // its contents can't be checked, so leave them out of the walk
        console.warn(
          `Skipping directory whose ignore files could not be read: ${dirUri} (${errorMessage(e)})`,
        );
        continue;
      }

      const ignoreContexts = [
        ...cur.ignoreContexts,
        {
          ignore: newIgnore,
          dirname: cur.walkableEntry.relativeUriPath,
        },
      ];
      ignoreFileTime += Date.now() - section;

      for (const entry of entries) {
        if (this.entryIsSymlink(entry)) {
          // If called from the root, a symlink either links to a real file in this repository,
          // and therefore will be walked OR it links to something outside of the repository and
          // we do not want to index it
          continue;
        }
        const walkableEntry = {
          name: entry[0],
          relativeUriPath: `${cur.walkableEntry.relativeUriPath}${cur.walkableEntry.relativeUriPath ? "/" : ""}${entry[0]}`,
          uri: joinPathsToUri(cur.walkableEntry.uri, entry[0]),
          type: entry[1],
          entry: entry,
        };

        let relPath = walkableEntry.relativeUriPath;
        if (this.entryIsDirectory(entry)) {
          relPath = `${relPath}/`;
        } else {
          if (this.options.include === "dirs") {
            continue;
          }
        }
        let shouldIgnore = false;
        let ignoredByName: boolean | undefined;
        for (const ig of ignoreContexts) {
          if (shouldIgnore) {
            continue;
          }
          // remove the directory name and path separator from the match path, unless this an ignore file
          // in the root directory
          const prefixLength =
            ig.dirname.length === 0 ? 0 : ig.dirname.length + 1;
          // The ignore library expects a path relative to the ignore file location
          const matchPath = relPath.substring(prefixLength);
          section = Date.now();
          if (defaults.split && ig.ignore === defaultAndGlobalIgnores) {
            // A directory without its own ignore files: see DefaultIgnores
            if (ignoredByName === undefined) {
              const isDir = this.entryIsDirectory(entry);
              ignoredByName = defaults.split.byName.ignores(
                isDir ? `${entry[0]}/` : entry[0],
              );
            }
            if (ignoredByName || defaults.split.byPath.ignores(matchPath)) {
              shouldIgnore = true;
            }
          } else if (ig.ignore.ignores(matchPath)) {
            shouldIgnore = true;
          }
          ignoreTime += Date.now() - section;
        }
        if (shouldIgnore) {
          continue;
        }

        if (this.entryIsDirectory(entry)) {
          if (this.options.recursive) {
            stack.push({
              walkableEntry,
              ignoreContexts,
            });
          }
          if (this.options.include !== "files") {
            // if yielding dirs or both, walker includes relative paths
            const trailingSlash = this.options.include === "dirs" ? "" : "/";
            if (this.options.returnRelativeUrisPaths) {
              yield walkableEntry.relativeUriPath + trailingSlash;
            } else {
              yield walkableEntry.uri + trailingSlash;
            }
          }
        } else if (this.options.include !== "dirs") {
          if (this.options.returnRelativeUrisPaths) {
            yield walkableEntry.relativeUriPath;
          } else {
            yield walkableEntry.uri;
          }
        }
      }
    }
    // console.log(
    //   `Walk Dir Result:\nSource: ${this.options.source ?? "unknown"}\nDir: ${this.uri}\nDuration: ${Date.now() - start}ms:\n\tList dir: ${listDirTime}ms (${listDirCacheHits}/${dirs} cache hits)\n\tIgnore files: ${ignoreFileTime}ms (${ignoreCacheHits}/${dirs} cache hits)\n\tIgnoring: ${ignoreTime}ms`,
    // );
  }

  private entryIsDirectory(entry: Entry) {
    return entry[1] === (2 as FileType.Directory);
  }

  private entryIsSymlink(entry: Entry) {
    return entry[1] === (64 as FileType.SymbolicLink);
  }
}

const defaultOptions: WalkerOptions = {
  include: "files",
  returnRelativeUrisPaths: false,
  recursive: true,
};

export async function* walkDirAsync(
  path: string,
  ide: IDE,
  _optionOverrides?: WalkerOptions,
): AsyncGenerator<string> {
  const options = { ...defaultOptions, ..._optionOverrides };
  yield* new DFSWalker(path, ide, options).walk();
}

export async function walkDir(
  uri: string,
  ide: IDE,
  _optionOverrides?: WalkerOptions,
): Promise<string[]> {
  let urisOrRelativePaths: string[] = [];
  for await (const p of walkDirAsync(uri, ide, _optionOverrides)) {
    urisOrRelativePaths.push(p);
  }
  return urisOrRelativePaths;
}

export async function walkDirs(
  ide: IDE,
  _optionOverrides?: WalkerOptions,
  dirs?: string[], // Can pass dirs to prevent duplicate calls
): Promise<string[]> {
  const workspaceDirs = dirs ?? (await ide.getWorkspaceDirs());
  const results = await Promise.all(
    workspaceDirs.map((dir) =>
      // One unreadable workspace folder must not empty the results for the rest
      walkDir(dir, ide, _optionOverrides).catch((e) => {
        console.warn(
          `Skipping workspace folder that could not be listed: ${dir} (${errorMessage(e)})`,
        );
        return [];
      }),
    ),
  );
  return results.flat();
}

function errorMessage(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export async function getIgnoreContext(
  currentDir: string,
  currentDirEntries: Entry[],
  ide: IDE,
  defaultAndGlobalIgnores: Ignore,
) {
  const dirFiles = currentDirEntries
    .filter(([_, entryType]) => entryType === (1 as FileType.File))
    .map(([name, _]) => name);

  // Find ignore files and get ignore arrays from their contexts
  // These are done separately so that .continueignore can override .gitignore
  const gitIgnoreFile = dirFiles.find((name) => name === ".gitignore");
  const continueIgnoreFile = dirFiles.find(
    (name) => name === ".continueignore",
  );

  const getGitIgnorePatterns = async () => {
    if (gitIgnoreFile) {
      // joinPathsToUri: roots like file:///proj/ or adt://sys have no
      // single trailing-slash-free form to append to
      const contents = await ide.readFile(
        joinPathsToUri(currentDir, ".gitignore"),
      );
      return gitIgArrayFromFile(contents);
    }
    return [];
  };
  const getContinueIgnorePatterns = async () => {
    if (continueIgnoreFile) {
      const contents = await ide.readFile(
        joinPathsToUri(currentDir, ".continueignore"),
      );
      return gitIgArrayFromFile(contents);
    }
    return [];
  };

  const ignoreArrays = await Promise.all([
    getGitIgnorePatterns(),
    getContinueIgnorePatterns(),
  ]);

  if (ignoreArrays[0].length === 0 && ignoreArrays[1].length === 0) {
    return defaultAndGlobalIgnores;
  }

  // Note precedence here!
  const ignoreContext = ignore()
    .add(ignoreArrays[0]) // gitignore
    .add(defaultAndGlobalIgnores) // default file/folder ignores followed by global .continueignore - this is combined for speed
    .add(ignoreArrays[1]); // local .continueignore

  return ignoreContext;
}
