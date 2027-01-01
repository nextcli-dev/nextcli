import type { BaseLlmApi } from "@nextcli/openai-adapters";

import { services } from "../services/index.js";
import { addReports } from "../stream/backgroundReports.js";
import { messageQueue } from "../stream/messageQueue.js";
import {
  onSubagentsChanged,
  runningSubagents,
  runToWake,
} from "../subagent/background.js";
import { reportFailureTool } from "../tools/reportFailure.js";
import { outsideTraceChain } from "../trace/trace.js";
import { updateAgentMetadata } from "../util/exit.js";
import { formatError } from "../util/formatError.js";
import { logger } from "../util/logger.js";

import {
  checkAgentComplete,
  removePartialAssistantMessage,
  type ServerState,
  streamChatResponseWithInterruption,
} from "./serve.helpers.js";

/**
 * The turns of the server's main agent, one at a time: on the messages in the
 * queue, and without one, on the reports of background subagents that came
 */
export function serverTurns(state: ServerState, llmApi: BaseLlmApi) {
  // After /pause, isProcessing is false while the turn still ends
  let running = false;
  let reportsHeld = false;

  const run = async (): Promise<void> => {
    if (running) {
      return;
    }
    running = true;
    let processedMessage = false;
    while (state.serverRunning) {
      const queuedMessage = messageQueue.getNextMessage();
      const wakeUp = queuedMessage || reportsHeld ? undefined : runToWake();
      if (!queuedMessage && !wakeUp) {
        break;
      }

      reportsHeld = false;
      state.isProcessing = true;
      state.lastActivity = Date.now();
      processedMessage = true;

      // Add what the turn answers via ChatHistoryService (single source of
      // truth): the reports that came, then the user's message
      try {
        addReports(services.chatHistory.getHistory());
        if (queuedMessage) {
          services.chatHistory.addUserMessage(queuedMessage.message);
        }
      } catch {
        // Fallback to local array if service unavailable
        if (queuedMessage) {
          state.session.history.push({
            message: { role: "user", content: queuedMessage.message },
            contextItems: [],
          });
        }
      }

      try {
        // Create new abort controller for this response
        state.currentAbortController = new AbortController();

        // Stream the response with interruption support
        await streamChatResponseWithInterruption(
          state,
          llmApi,
          state.currentAbortController,
          () => false,
          wakeUp?.budget,
        );

        // No direct persistence here; ChatHistoryService handles persistence when appropriate

        state.lastActivity = Date.now();

        // Update metadata after successful agent turn
        try {
          const history = services.chatHistory?.getHistory();
          await updateAgentMetadata({
            history,
            isComplete:
              checkAgentComplete(history) && runningSubagents().length === 0,
          });
        } catch (metadataErr) {
          logger.debug(
            "Failed to update metadata after turn (non-critical)",
            metadataErr as any,
          );
        }
      } catch (e: any) {
        if (e.name === "AbortError") {
          logger.debug("Response interrupted");
          removePartialAssistantMessage(state.session.history);
        } else {
          logger.error(`Error: ${formatError(e)}`);

          // Add error message via ChatHistoryService
          const errorMessage = `Error: ${formatError(e)}`;
          try {
            services.chatHistory.addAssistantMessage(errorMessage);
          } catch {
            state.session.history.push({
              message: { role: "assistant", content: errorMessage },
              contextItems: [],
            });
          }

          // Report failure to control plane (retries exhausted or non-retryable error)
          try {
            await reportFailureTool.run({
              errorMessage: formatError(e),
            });
          } catch (reportError) {
            logger.error(
              `Failed to report agent failure: ${formatError(reportError)}`,
            );
            // Don't block on reporting failure
          }
        }
      } finally {
        state.currentAbortController = null;
        state.isProcessing = false;
      }
    }
    running = false;

    // With a subagent still running, the agent goes on when it reports
    if (
      processedMessage &&
      state.serverRunning &&
      messageQueue.getQueueLength() === 0 &&
      runningSubagents().length === 0
    ) {
      await services.storageSync.markAgentStatusUnread();
    }
  };

  onSubagentsChanged(() => {
    state.lastActivity = Date.now();
    // A report comes in the async context of the run that started its
    // subagent, which the next turn isn't part of
    void outsideTraceChain(run);
  });

  return {
    /** Runs what waits for a turn, unless turns run already */
    run,
    /** Keeps reports for the next message: they don't start a turn */
    holdReports: () => {
      reportsHeld = true;
    },
  };
}
