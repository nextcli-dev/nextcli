import { logger } from "../util/logger.js";

import { handleToolCalls } from "./handleToolCalls.js";
import type { StreamCallbacks } from "./streamChatResponse.types.js";

/** Ends a response's text: a newline in the console, then the callback */
export function handleContentDisplay(
  content: string,
  callbacks: StreamCallbacks | undefined,
  isHeadless: boolean,
): void {
  // Add newline after content if needed
  if (!callbacks?.onContent && !isHeadless && content) {
    logger.info("");
  }

  // Notify content complete
  if (content && callbacks?.onContentComplete) {
    callbacks.onContentComplete(content);
  }
}

/**
 * Shows and stores the answer of a run's last call. Tool calls in it are
 * dropped, not run.
 */
export async function saveFinalAnswer(
  options: Omit<Parameters<typeof handleToolCalls>[0], "toolCalls">,
): Promise<void> {
  handleContentDisplay(options.content, options.callbacks, options.isHeadless);
  await handleToolCalls({ ...options, toolCalls: [] });
}
