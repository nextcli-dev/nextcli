import { fetchUrlContent } from "@nextcli/fetch/page";
import { ContinueError, ContinueErrorReason } from "@nextcli/tool-logic";

import { JSDOM } from "../../stubs/jsdom.js";
import {
  parseEnvNumber,
  truncateOutputFromEnd,
} from "../util/truncateOutput.js";

import { createGuardedFetch } from "./fetchGuard.js";
import { getRunSafetyOptions } from "./runSafetyOptions.js";
import { Tool, ToolRunContext } from "./types.js";

// Output truncation defaults
const DEFAULT_FETCH_MAX_CHARS = 20000;

function getFetchMaxChars(): number {
  return parseEnvNumber(
    process.env.CONTINUE_CLI_FETCH_MAX_OUTPUT_LENGTH,
    DEFAULT_FETCH_MAX_CHARS,
  );
}

export const fetchTool: Tool = {
  name: "Fetch",
  displayName: "Fetch",
  description:
    "Fetches content from a URL, converts to markdown, and handles long content with truncation",
  parameters: {
    type: "object",
    required: ["url"],
    properties: {
      url: {
        type: "string",
        description: "The URL to fetch content from",
      },
    },
  },
  readonly: true,
  isBuiltIn: true,
  preprocess: async (args) => {
    return {
      preview: [
        {
          type: "text",
          content: `Will fetch: ${args.url}`,
        },
      ],
      args,
    };
  },
  run: async (
    args: { url: string },
    context?: ToolRunContext,
  ): Promise<string> => {
    const { url } = args;

    try {
      // Suppress console errors from JSDOM CSS parsing
      const originalConsoleError = console.error;
      console.error = () => {};

      // Use the core fetchUrlContent implementation. Every request it makes,
      // redirects and the favicon included, goes through the guard: public
      // addresses only unless --allow-private-fetch, never cloud metadata.
      // It stops when the turn is interrupted.
      const contextItems = await fetchUrlContent(
        url,
        createGuardedFetch({
          allowPrivate: getRunSafetyOptions().allowPrivateFetch,
          signal: context?.signal,
        }),
        (html) => new JSDOM(html).window.document,
      );

      // Restore console.error
      console.error = originalConsoleError;

      if (contextItems.length === 0) {
        throw new ContinueError(
          ContinueErrorReason.Unspecified,
          `Could not fetch content from ${url}`,
        );
      }

      // Format the results for CLI display
      const combinedContent = contextItems
        .filter((item) => item.name !== "Truncation warning")
        .map((item) => item.content)
        .join("\n\n");

      // Apply CLI-level truncation
      const maxChars = getFetchMaxChars();
      const { output: truncatedOutput } = truncateOutputFromEnd(
        combinedContent,
        maxChars,
        "fetched content",
      );

      return truncatedOutput;
    } catch (error) {
      if (error instanceof ContinueError) {
        throw error;
      }
      throw new Error(
        `Error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
};
