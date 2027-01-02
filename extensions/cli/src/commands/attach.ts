import { createServeClient, normalizeServeUrl } from "../attach/serveClient.js";
import { configureConsoleForHeadless } from "../init.js";
import { startAttachTUIChat } from "../ui/index.js";
import { gracefulExit } from "../util/exit.js";
import { formatError } from "../util/formatError.js";
import { logger } from "../util/logger.js";

export interface AttachCommandOptions {
  url?: string;
}

export async function attach(
  prompt?: string,
  options: AttachCommandOptions = {},
): Promise<void> {
  configureConsoleForHeadless(false);
  logger.configureHeadlessMode(false);

  let baseUrl: string;
  try {
    baseUrl = normalizeServeUrl(options.url);
  } catch (error) {
    console.error(`Error: ${formatError(error)}`);
    await gracefulExit(1);
    return;
  }

  const client = createServeClient(baseUrl);
  let initialState;
  try {
    initialState = await client.getState();
  } catch (error) {
    console.error(
      `Error: Could not reach cn serve at ${baseUrl}: ${formatError(error)}`,
    );
    await gracefulExit(1);
    return;
  }

  try {
    await startAttachTUIChat({
      client,
      initialState,
      initialPrompt: prompt,
    });
  } catch (error) {
    console.error(`Error: ${formatError(error)}`);
    await gracefulExit(1);
  }
}
