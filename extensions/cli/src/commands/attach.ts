import { createServeClient } from "../attach/serveClient.js";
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

  try {
    const client = createServeClient(options.url);
    const initialState = await client.getState().catch((error) => {
      throw new Error(
        `Could not reach cn serve at ${client.baseUrl}: ${formatError(error)}`,
      );
    });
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
