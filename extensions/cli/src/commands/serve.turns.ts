import { services } from "../services/index.js";
import { addReports } from "../stream/backgroundReports.js";
import { messageQueue, type QueuedMessage } from "../stream/messageQueue.js";
import {
  onSubagentsChanged,
  runningSubagents,
  runToWake,
} from "../subagent/background.js";
import { reportFailureTool } from "../tools/reportFailure.js";
import { outsideTraceChain } from "../trace/trace.js";
import { beginTurnSnapshot, finishTurnSnapshot } from "../undo/turnSnapshot.js";
import { updateAgentMetadata } from "../util/exit.js";
import { formatError } from "../util/formatError.js";
import { logger } from "../util/logger.js";

import {
  checkAgentComplete,
  removePartialAssistantMessage,
  type ServerState,
  streamChatResponseWithInterruption,
} from "./serve.helpers.js";
import { historyItemForMessage, runServeShell } from "./serve.input.js";

function endTurn(state: ServerState): void {
  state.currentAbortController = null;
  state.isProcessing = false;
}

/** Apply reports and the queued line. Shell commands finish without a model turn. */
async function applyQueuedInput(
  state: ServerState,
  queuedMessage: QueuedMessage | undefined,
): Promise<boolean> {
  if (queuedMessage?.shell) {
    try {
      await runServeShell(queuedMessage.message, state);
    } catch (error) {
      services.chatHistory.addAssistantMessage(`Error: ${formatError(error)}`);
    }
    return true;
  }
  addReports(services.chatHistory.getHistory());
  if (queuedMessage) {
    const item = await historyItemForMessage(
      queuedMessage.message,
      queuedMessage.imageMap,
    );
    services.chatHistory.setHistory([
      ...services.chatHistory.getHistory(),
      item,
    ]);
  }
  return false;
}

/**
 * The turns of the server's main agent, one at a time: on the messages in the
 * queue, and without one, on the reports of background subagents that came
 */
export function serverTurns(state: ServerState) {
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

      // A shell line is not a model turn, so a pause still holds reports.
      if (!queuedMessage?.shell) reportsHeld = false;
      state.isProcessing = true;
      state.lastActivity = Date.now();
      processedMessage = true;

      // /pause can arrive even before files, images or the first capture finish.
      const controller = new AbortController();
      state.currentAbortController = controller;

      // Add what the turn answers via ChatHistoryService (single source of
      // truth): the reports that came, then the queued input (shell commands
      // run without a model turn).
      try {
        if (await applyQueuedInput(state, queuedMessage)) {
          endTurn(state);
          continue;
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

      if (controller.signal.aborted) {
        endTurn(state);
        continue;
      }

      const snapshotTurn = await beginTurnSnapshot().catch((error) => {
        logger.warn("Turn snapshot failed", { error });
        return undefined;
      });
      try {
        if (controller.signal.aborted) continue;

        // A selector can replace both the model and its provider between turns.
        await streamChatResponseWithInterruption(
          state,
          state.llmApi,
          controller,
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
        if (snapshotTurn) {
          await finishTurnSnapshot(snapshotTurn).catch((error) =>
            logger.warn("Turn end snapshot failed", { error }),
          );
        }
        endTurn(state);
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
    get busy() {
      return running;
    },
    // Use the turn lock, not isProcessing: a paused turn may still be
    // finishing its snapshot. Reports and queued input wait for the command.
    async command<T>(work: () => Promise<T>): Promise<T> {
      if (running) throw new Error("Wait for the current turn to finish.");
      running = true;
      try {
        return await work();
      } finally {
        running = false;
        state.lastActivity = Date.now();
        void run();
      }
    },
    /** Keeps reports for the next message: they don't start a turn */
    holdReports: () => {
      reportsHeld = true;
    },
  };
}
