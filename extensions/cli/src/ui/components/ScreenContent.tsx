import type { AnswerSet } from "@nextcli/ask-question";
import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import React from "react";

import { UpdateServiceState } from "src/services/types.js";

import { services as serviceInstances } from "../../services/index.js";
import { runningSubagents } from "../../subagent/background.js";
import { RestoreSelector } from "../../undo/RestoreSelector.js";
import type { UndoPlan } from "../../undo/SnapshotService.js";
import type { RestoreMode } from "../../undo/turnSnapshot.js";
import { ConfigSelector } from "../ConfigSelector.js";
import type { NavigationScreen } from "../context/NavigationContext.js";
import { DiffViewer } from "../DiffViewer.js";
import { EditMessageSelector } from "../EditMessageSelector.js";
import type {
  ActivePermissionRequest,
  ActiveQuizQuestion,
} from "../hooks/useChat.types.js";
import { JobsSelector } from "../JobsSelector.js";
import { MCPSelector } from "../MCPSelector.js";
import { ModelMenu } from "../ModelMenu.js";
import type { ConfigOption, ModelOption } from "../types/selectorTypes.js";
import { UpdateSelector } from "../UpdateSelector.js";

import { ChatScreenContent } from "./ChatScreenContent.js";
import { SessionSelectorWithLoading } from "./SessionSelectorWithLoading.js";

interface ScreenContentProps {
  isScreenActive: (screen: NavigationScreen) => boolean;
  services: any;
  handleConfigSelect: (config: ConfigOption) => Promise<void>;
  handleModelSelect: (model: ModelOption) => Promise<void>;
  handleSessionSelect: (sessionId: string) => Promise<void>;
  handleExportSession: (sessionId: string) => Promise<void>;
  handleReload: () => Promise<void>;
  closeCurrentScreen: () => void;
  activePermissionRequest: ActivePermissionRequest | null;
  permissionRequests: ActivePermissionRequest[];
  activeQuizQuestion: ActiveQuizQuestion | null;
  typedAtPrompt: string;
  handleTypeAtPrompt: (text: string) => void;
  handleTypingChange: (typing: boolean) => void;
  handleToolPermissionResponse: (
    requestId: string,
    approved: boolean,
    createPolicy?: boolean,
    stopStream?: boolean,
  ) => void;
  handleQuizAnswer: (requestId: string, answers: AnswerSet) => void;
  handleUserMessage: (message: string, imageMap?: Map<string, Buffer>) => void;
  isWaitingForResponse: boolean;
  isCompacting: boolean;
  inputMode: boolean;
  handleInterrupt: () => void;
  handleFileAttached: (filePath: string, content: string) => void;
  isInputDisabled: boolean;
  wasInterrupted?: boolean;
  isRemoteMode: boolean;
  onImageInClipboardChange?: (hasImage: boolean) => void;
  diffContent?: string;
  chatHistory?: ChatHistoryItem[];
  handleEditMessage?: (messageIndex: number, newContent: string) => void;
  onShowEditSelector?: () => void;
  onRefreshScreen?: () => void;
  restoreFromIndex?: number;
  handleRestore?: (plan: UndoPlan, mode: RestoreMode) => void;
  onShowRestore?: (fromIndex: number) => void;
}

const snapshotService = serviceInstances.snapshot;

function hideScreenContent(state?: UpdateServiceState) {
  return (
    (state?.status === "checking" && state?.autoUpdate) ||
    (state?.isAutoUpdate &&
      (state?.status === "updating" || state?.status === "updated"))
  );
}

export const ScreenContent: React.FC<ScreenContentProps> = ({
  isScreenActive,
  services,
  handleConfigSelect,
  handleModelSelect,
  handleSessionSelect,
  handleExportSession,
  handleReload: _handleReload,
  closeCurrentScreen,
  activePermissionRequest,
  permissionRequests,
  activeQuizQuestion,
  typedAtPrompt,
  handleTypeAtPrompt,
  handleTypingChange,
  handleToolPermissionResponse,
  handleQuizAnswer,
  handleUserMessage,
  isWaitingForResponse,
  isCompacting,
  inputMode,
  handleInterrupt,
  handleFileAttached,
  isInputDisabled,
  wasInterrupted = false,
  isRemoteMode,
  onImageInClipboardChange,
  diffContent,
  chatHistory = [],
  handleEditMessage,
  onShowEditSelector,
  onRefreshScreen,
  restoreFromIndex,
  handleRestore,
  onShowRestore,
}) => {
  if (hideScreenContent(services.update)) {
    return null;
  }

  // Config selector
  if (isScreenActive("config")) {
    return (
      <ConfigSelector
        onSelect={handleConfigSelect}
        onCancel={closeCurrentScreen}
      />
    );
  }

  if (isScreenActive("mcp")) {
    return <MCPSelector onCancel={closeCurrentScreen} />;
  }

  if (isScreenActive("update")) {
    return <UpdateSelector onCancel={closeCurrentScreen} />;
  }

  // Model selector
  if (isScreenActive("model")) {
    return (
      <ModelMenu
        onSelectModel={handleModelSelect}
        onCancel={closeCurrentScreen}
      />
    );
  }

  // Session selector
  if (isScreenActive("session")) {
    return (
      <SessionSelectorWithLoading
        onSelect={handleSessionSelect}
        onExit={closeCurrentScreen}
      />
    );
  }

  // Export selector
  if (isScreenActive("export")) {
    return (
      <SessionSelectorWithLoading
        onSelect={handleExportSession}
        onExit={closeCurrentScreen}
      />
    );
  }

  // Jobs selector
  if (isScreenActive("jobs")) {
    return (
      <JobsSelector
        onCancel={closeCurrentScreen}
        approvalsWaiting={permissionRequests.length}
      />
    );
  }

  // Diff viewer overlay
  if (isScreenActive("diff")) {
    return (
      <DiffViewer
        diffContent={diffContent || ""}
        onClose={closeCurrentScreen}
      />
    );
  }

  // Edit message selector
  if (isScreenActive("edit")) {
    return (
      <EditMessageSelector
        chatHistory={chatHistory}
        onEdit={(messageIndex, newContent) => {
          if (handleEditMessage) {
            handleEditMessage(messageIndex, newContent);
          }
          closeCurrentScreen();
        }}
        onExit={closeCurrentScreen}
        canRestore={(index) =>
          runningSubagents().length === 0 &&
          snapshotService.canRestore(chatHistory, index)
        }
        onRestore={onShowRestore}
      />
    );
  }

  if (isScreenActive("restore") && restoreFromIndex !== undefined) {
    return (
      <RestoreSelector
        chatHistory={chatHistory}
        fromIndex={restoreFromIndex}
        onConfirm={(plan, mode) => {
          closeCurrentScreen();
          handleRestore?.(plan, mode);
        }}
        onCancel={closeCurrentScreen}
      />
    );
  }

  // Chat screen with input area
  if (isScreenActive("chat")) {
    return (
      <ChatScreenContent
        activePermissionRequest={activePermissionRequest}
        activeQuizQuestion={activeQuizQuestion}
        handleToolPermissionResponse={handleToolPermissionResponse}
        handleQuizAnswer={handleQuizAnswer}
        handleUserMessage={handleUserMessage}
        isWaitingForResponse={isWaitingForResponse}
        isCompacting={isCompacting}
        inputMode={inputMode}
        handleInterrupt={handleInterrupt}
        assistant={services.config?.config || undefined}
        wasInterrupted={wasInterrupted}
        handleFileAttached={handleFileAttached}
        isInputDisabled={isInputDisabled}
        isRemoteMode={isRemoteMode}
        onImageInClipboardChange={onImageInClipboardChange}
        onShowEditSelector={onShowEditSelector}
        onRefreshScreen={onRefreshScreen}
        typedAtPrompt={typedAtPrompt}
        handleTypeAtPrompt={handleTypeAtPrompt}
        handleTypingChange={handleTypingChange}
      />
    );
  }

  return null;
};
