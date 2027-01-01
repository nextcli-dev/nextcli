import * as path from "node:path";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { getLastNPathParts } from "@nextcli/tool-logic";
import { v4 as uuidv4 } from "uuid";

import { logger } from "src/util/logger.js";

import { DEFAULT_SESSION_TITLE } from "../../constants/session.js";
import { clearLastResponseUsage } from "../../context/lastUsage.js";
import { loadSession, startNewSession } from "../../session.js";
import { messageQueue } from "../../stream/messageQueue.js";
import { dropSubagents } from "../../subagent/background.js";
import { telemetryService } from "../../telemetry/telemetryService.js";

import { processImagePlaceholder } from "./useChat.imageProcessing.js";
import { SlashCommandResult } from "./useChat.types.js";

/**
 * Initialize chat history
 */
export async function initChatHistory(
  resume?: boolean,
  _additionalRules?: string[],
): Promise<ChatHistoryItem[]> {
  if (resume) {
    const savedSession = loadSession();
    if (savedSession) {
      return savedSession.history;
    }
  }

  // Start with empty history - system message will be injected when needed
  return [];
}

/**
 * Handle /config command
 */
export function handleConfigCommand(onShowConfigSelector: () => void): void {
  onShowConfigSelector();
}

interface ProcessSlashCommandResultOptions {
  result: SlashCommandResult;
  chatHistory: ChatHistoryItem[];
  setChatHistory: React.Dispatch<React.SetStateAction<ChatHistoryItem[]>>;
  onShowConfigSelector: () => void;
  onShowModelSelector?: () => void;
  onShowUpdateSelector?: () => void;
  onShowMCPSelector?: () => void;
  onShowSessionSelector?: () => void;
  onShowJobsSelector?: () => void;
  onShowExportSelector?: () => void;
  onClear?: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
}

/**
 * Process slash command results
 */
export function processSlashCommandResult({
  result,
  chatHistory,
  setChatHistory,
  onShowConfigSelector,
  onShowUpdateSelector,
  onShowModelSelector,
  onShowMCPSelector,
  onShowSessionSelector,
  onShowJobsSelector,
  onShowExportSelector,
  onClear,
  onUndo,
  onRedo,
}: ProcessSlashCommandResultOptions): string | null {
  if (result.exit) {
    messageQueue.clear();
    import("../../util/exit.js").then(({ gracefulExit }) => gracefulExit(0));
  }

  if (result.openMcpSelector) {
    onShowMCPSelector?.();
    return null;
  }

  if (result.openUpdateSelector) {
    onShowUpdateSelector?.();
    return null;
  }

  if (result.openConfigSelector) {
    onShowConfigSelector();
    return null;
  }

  if (result.openModelSelector && onShowModelSelector) {
    onShowModelSelector();
    return null;
  }

  if (result.openSessionSelector && onShowSessionSelector) {
    onShowSessionSelector();
    return null;
  }

  if (result.openJobsSelector && onShowJobsSelector) {
    onShowJobsSelector();
    return null;
  }

  if (result.openExportSelector && onShowExportSelector) {
    onShowExportSelector();
    return null;
  }

  if (result.undo && onUndo) {
    onUndo();
    return null;
  }

  if (result.redo && onRedo) {
    onRedo();
    return null;
  }

  if (result.clear) {
    clearLastResponseUsage();
    dropSubagents();
    const systemMessage = chatHistory.find(
      (item) => item.message.role === "system",
    );
    const newHistory = systemMessage ? [systemMessage] : [];

    // Start a new session with a new sessionId
    startNewSession(newHistory);

    setChatHistory(newHistory);

    // Reset intro message state to show it again after clearing
    if (onClear) {
      onClear();
    }

    if (result.output) {
      setChatHistory([
        {
          message: {
            role: "system",
            content: result.output,
          },
          contextItems: [],
        },
      ]);
    }
    return null;
  }

  if (result.output) {
    setChatHistory((prev) => [
      ...prev,
      {
        message: {
          role: "system",
          content: result.output || "",
        },
        contextItems: [],
      },
    ]);
    return null;
  }

  return result.newInput || null;
}

/**
 * Stops the background subagents that messages being removed started, and
 * drops their reports: nothing in the conversation would say what they are
 */
export function dropSubagentsOf(removed: ChatHistoryItem[]): void {
  const toolCallIds = removed.flatMap(
    (item) => item.toolCallStates?.map((state) => state.toolCallId) ?? [],
  );
  dropSubagents(new Set(toolCallIds));
}

/**
 * Format message with attached files and images - returns a complete ChatHistoryItem
 */
export async function formatMessageWithFiles(
  message: string,
  attachedFiles: Array<{ path: string; content: string }>,
  imageMap?: Map<string, Buffer>,
): Promise<import("@nextcli/chat-contracts").ChatHistoryItem> {
  // Convert attached files to context items
  const contextItems = attachedFiles.map((file) => ({
    id: {
      providerTitle: "file",
      itemId: uuidv4(),
    },
    content: file.content,
    name: path.basename(file.path),
    description: getLastNPathParts(file.path, 2),
    uri: {
      type: "file" as const,
      value: `file://${file.path}`,
    },
  }));

  // Process message content for images
  let messageContent: import("@nextcli/chat-contracts").MessageContent =
    message;

  if (imageMap && imageMap.size > 0) {
    const messageParts: import("@nextcli/chat-contracts").MessagePart[] = [];
    let textContent = message;

    // Replace image placeholders with image parts
    for (const [placeholder, originalImageBuffer] of imageMap.entries()) {
      const result = await processImagePlaceholder(
        placeholder,
        originalImageBuffer,
        textContent,
        messageParts,
      );
      textContent = result.textContent;
    }

    // Add any remaining text
    if (textContent) {
      messageParts.push({
        type: "text",
        text: textContent,
      });
    }

    // Use message parts if we have images, otherwise keep as string
    if (messageParts.length > 0) {
      messageContent = messageParts;
    }
  }

  return {
    message: {
      role: "user",
      content: messageContent,
    },
    contextItems,
  };
}

/**
 * Track telemetry for user message
 */
export function trackUserMessage(message: string, _model?: any): void {
  telemetryService.startActiveTime();
  telemetryService.logUserPrompt(message.length, message);
}

/**
 * Generate a title for the session based on the first assistant response
 */
export async function generateSessionTitle(
  assistantResponse: string,
  llmApi: any,
  model: any,
  currentSessionTitle?: string,
): Promise<string | undefined> {
  // Only generate title for untitled sessions
  if (currentSessionTitle && currentSessionTitle !== DEFAULT_SESSION_TITLE) {
    return undefined;
  }

  if (!assistantResponse || !llmApi || !model) {
    return undefined;
  }

  try {
    const { describeChatTitle } = await import("../../conversion/chatTitle.js");
    const generatedTitle = await describeChatTitle(
      llmApi,
      model,
      assistantResponse,
    );

    logger.debug("Generated session title", {
      original: currentSessionTitle,
      generated: generatedTitle,
    });

    return generatedTitle;
  } catch (error) {
    logger.error("Failed to generate session title:", error);
    return undefined;
  }
}
