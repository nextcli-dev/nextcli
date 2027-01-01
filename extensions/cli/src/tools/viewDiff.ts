import * as child_process from "child_process";
import * as fs from "fs";
import * as util from "util";

import { plainSubdirectory } from "@continuedev/terminal-security";

import {
  parseEnvNumber,
  truncateOutputFromEnd,
} from "../util/truncateOutput.js";

import { Tool, ToolRunContext } from "./types.js";

// Output truncation defaults
const DEFAULT_DIFF_MAX_CHARS = 50000;

function getDiffMaxChars(): number {
  return parseEnvNumber(
    process.env.CONTINUE_CLI_DIFF_MAX_OUTPUT_LENGTH,
    DEFAULT_DIFF_MAX_CHARS,
  );
}

const execPromise = util.promisify(child_process.exec);

export const viewDiffTool: Tool = {
  name: "Diff",
  displayName: "Diff",
  description: "View all uncommitted changes in the git repository",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "A folder inside the working directory to run git diff in (defaults to the working directory)",
      },
    },
  },
  readonly: true,
  isBuiltIn: true,
  preprocess: async (args) => {
    return {
      args,
      preview: [
        {
          type: "text",
          content: "Will show git diff",
        },
      ],
    };
  },
  run: async (
    args: { path?: string },
    context?: ToolRunContext,
  ): Promise<string> => {
    try {
      if (args.path && !fs.existsSync(args.path)) {
        return `Error: Path does not exist: ${args.path}`;
      }
      // git run in a folder reads the configuration of the repository it
      // finds there, which can name a program to run (core.fsmonitor). A
      // commit can add a folder git takes for a repository of its own, so
      // only the working directory and plain folders inside it qualify, as
      // for a `cd` that starts a terminal command. The path is no shell
      // word, so names such as `@types`, `C++` or `src\sub` qualify.
      const repoPath = args.path
        ? plainSubdirectory(args.path, process.cwd())
        : process.cwd();
      if (repoPath === undefined) {
        return `Error: Diff runs only in the working directory or a folder inside it, outside .git and not in a folder git reads as a repository of its own: ${args.path}`;
      }

      try {
        await execPromise("git rev-parse --is-inside-work-tree", {
          cwd: repoPath,
        });
      } catch {
        return `Error: The specified path is not a git repository: ${repoPath}`;
      }

      // A failing git diff rejects; one that only warns, such as "LF will
      // be replaced by CRLF" with core.autocrlf, still printed the diff
      const { stdout } = await execPromise("git diff", {
        cwd: repoPath,
        signal: context?.signal,
      });

      if (!stdout.trim()) {
        return "No changes detected in the git repository.";
      }

      const maxChars = getDiffMaxChars();
      const { output: truncatedOutput } = truncateOutputFromEnd(
        stdout,
        maxChars,
        "diff output",
      );

      return `Git diff for repository at ${repoPath}:\n\n${truncatedOutput}`;
    } catch (error) {
      return `Error running git diff: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  },
};
