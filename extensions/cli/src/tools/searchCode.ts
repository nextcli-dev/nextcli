import * as child_process from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as util from "util";

import { isGitInternalPath } from "@continuedev/terminal-security";
import { ContinueError, ContinueErrorReason } from "@nextcli/tool-logic";
import { findUp } from "find-up";

import { parseEnvNumber } from "../util/truncateOutput.js";

import { Tool, ToolRunContext } from "./types.js";

// No shell: the pattern and path the model chooses and the .gitignore
// lines of the repository under review are arguments, never shell syntax
const execFilePromise = util.promisify(child_process.execFile);

async function getGitignorePatterns() {
  const gitIgnorePath = await findUp(".gitignore");
  if (!gitIgnorePath) return [];
  const content = fs.readFileSync(gitIgnorePath, "utf-8");
  const ignorePatterns = [];
  for (let line of content.trim().split("\n")) {
    line = line.trim();
    if (line.startsWith("#") || line === "") continue; // ignore comments and empty line
    if (line.startsWith("!")) continue; // ignore negated ignores
    ignorePatterns.push(line);
  }
  return ignorePatterns;
}

// procedure 1: search with ripgrep
export async function checkIfRipgrepIsInstalled(): Promise<boolean> {
  try {
    await execFilePromise("rg", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

async function searchWithRipgrep(
  pattern: string,
  searchPath: string,
  filePattern?: string,
  signal?: AbortSignal,
) {
  const args = ["--line-number", "--with-filename", "--color", "never"];
  if (filePattern) {
    args.push("-g", filePattern);
  }
  for (const ignorePattern of await getGitignorePatterns()) {
    args.push("-g", `!${ignorePattern}`);
  }
  // Last, so it wins over the globs above and over an ignore file in the
  // tree (.ignore, .rgignore) that lists `!.git`, where a CI checkout can
  // keep its token
  args.push("-g", "!.git", "-e", pattern, "--", searchPath);
  const { stdout, stderr } = await execFilePromise("rg", args, { signal });
  return { stdout, stderr };
}

// procedure 2: search with grep on unix or findstr on windows
async function searchWithGrepOrFindstr(
  pattern: string,
  searchPath: string,
  filePattern?: string,
  signal?: AbortSignal,
) {
  if (process.platform === "win32") {
    // findstr reads a file pattern as a path (`..\..\.env`) or, from `/`
    // or `-`, as an option (`/D:C:\Users`, `/F:list`), so only a file name
    // qualifies here
    if (filePattern && /^-|[\\/:]|^\.*$/.test(filePattern)) {
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        `Without ripgrep, Search on Windows takes a file_pattern that is a file name such as *.ts, with no folder: ${filePattern}`,
      );
    }
    // findstr takes no ignore patterns and can't skip a folder, so lines
    // from .git are dropped from its output. /C: keeps a pattern that
    // starts with `/` from being read as an option.
    const { stdout, stderr } = await execFilePromise(
      "findstr",
      ["/S", "/N", "/P", "/R", `/C:${pattern}`, filePattern || "*"],
      { cwd: searchPath, signal },
    );
    return { stdout: withoutGitFolderLines(stdout), stderr };
  }
  // -r doesn't follow symlinks, as -R does (a committed `docs` -> .git)
  const args = ["-r", "-n", "-H", "-I"];
  for (const ignorePattern of await getGitignorePatterns()) {
    // ignorePattern can be a file or a directory
    args.push(`--exclude=${ignorePattern}`, `--exclude-dir=${ignorePattern}`);
  }
  if (filePattern) {
    args.push(`--include=${filePattern}`);
  }
  args.push("--exclude-dir=.git", "-e", pattern, ".");
  return await execFilePromise("grep", args, { cwd: searchPath, signal });
}

/**
 * Drops `file:line:text` lines whose file is inside a .git folder. The file
 * can start with a drive (`C:\repo\.git\config:2:text`).
 */
function withoutGitFolderLines(output: string): string {
  return output
    .split("\n")
    .filter((line) => {
      const end = line.indexOf(":", /^[A-Za-z]:[\\/]/.test(line) ? 2 : 0);
      return !isGitInternalPath(line.slice(0, end));
    })
    .join("\n");
}

// Output truncation defaults
const DEFAULT_SEARCH_MAX_RESULTS = 100;
const DEFAULT_SEARCH_MAX_RESULT_CHARS = 1000; // Max chars per result line

function getSearchMaxResults(): number {
  return parseEnvNumber(
    process.env.CONTINUE_CLI_SEARCH_CODE_MAX_RESULTS,
    DEFAULT_SEARCH_MAX_RESULTS,
  );
}

function getSearchMaxResultChars(): number {
  return parseEnvNumber(
    process.env.CONTINUE_CLI_SEARCH_CODE_MAX_RESULT_CHARS,
    DEFAULT_SEARCH_MAX_RESULT_CHARS,
  );
}

export const searchCodeTool: Tool = {
  name: "Search",
  displayName: "Search",
  description: "Search the codebase using ripgrep (rg) for a specific pattern",
  parameters: {
    type: "object",
    required: ["pattern"],
    properties: {
      pattern: {
        type: "string",
        description: "The search pattern to look for",
      },
      path: {
        type: "string",
        description: "The path to search in (defaults to current directory)",
      },
      file_pattern: {
        type: "string",
        description: "Optional file pattern to filter results (e.g., '*.ts')",
      },
    },
  },
  readonly: true,
  isBuiltIn: true,
  preprocess: async (args) => {
    const truncatedPattern =
      args.pattern.length > 50
        ? args.pattern.substring(0, 50) + "..."
        : args.pattern;
    return {
      args,
      preview: [
        {
          type: "text",
          content: `Will search for: "${truncatedPattern}"`,
        },
      ],
    };
  },
  run: async (
    args: {
      pattern: string;
      path?: string;
      file_pattern?: string;
    },
    context?: ToolRunContext,
  ): Promise<string> => {
    const searchPath = args.path || process.cwd();
    if (!fs.existsSync(searchPath)) {
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        `Path does not exist: ${searchPath}. This path is missing. Other files can still be read.`,
      );
    }
    if (
      isGitInternalPath(
        path.relative(
          fs.realpathSync(process.cwd()),
          fs.realpathSync(searchPath),
        ),
      )
    ) {
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        `Search doesn't look inside .git: ${searchPath}`,
      );
    }

    let stdout = "",
      stderr = "";
    try {
      if (await checkIfRipgrepIsInstalled()) {
        const results = await searchWithRipgrep(
          args.pattern,
          searchPath,
          args.file_pattern,
          context?.signal,
        );
        stdout = results.stdout;
        stderr = results.stderr;
      } else {
        const results = await searchWithGrepOrFindstr(
          args.pattern,
          searchPath,
          args.file_pattern,
          context?.signal,
        );
        stdout = results.stdout;
        stderr = results.stderr;
      }

      if (stderr) {
        return `Warning during search: ${stderr}\n\n${stdout}`;
      }

      if (!stdout.trim()) {
        return `No matches found for pattern "${args.pattern}"${
          args.file_pattern ? ` in files matching "${args.file_pattern}"` : ""
        }.`;
      }

      // Split the results into lines and limit the number of results
      const maxResults = getSearchMaxResults();
      const maxResultChars = getSearchMaxResultChars();

      const splitLines = stdout.split("\n");
      const lines = splitLines.filter((line) => line.length <= maxResultChars);
      if (lines.length === 0) {
        return `No matches found for pattern "${args.pattern}"${
          args.file_pattern ? ` in files matching "${args.file_pattern}"` : ""
        }.`;
      }
      const truncated = lines.length > maxResults;
      const limitedLines = lines.slice(0, maxResults);
      const resultText = limitedLines.join("\n");

      const truncationMessage = truncated
        ? `\n\n[Results truncated: showing ${maxResults} of ${lines.length} matches]`
        : "";

      return `Search results for pattern "${args.pattern}"${
        args.file_pattern ? ` in files matching "${args.file_pattern}"` : ""
      }:\n\n${resultText}${truncationMessage}`;
    } catch (error: any) {
      if (error instanceof ContinueError) {
        throw error;
      }
      if (error.code === 1) {
        return `No matches found for pattern "${args.pattern}"${
          args.file_pattern ? ` in files matching "${args.file_pattern}"` : ""
        }.`;
      }
      throw new Error(
        `Error executing search: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  },
};
