import type { AnswerSet } from "@nextcli/ask-question";
import React from "react";

import type { AssistantConfig } from "../../services/types.js";
import type {
  ActivePermissionRequest,
  ActiveQuizQuestion,
} from "../hooks/useChat.types.js";
import { UserInput } from "../UserInput.js";

import { QuizPrompt } from "./QuizPrompt.js";
import { ToolPermissionSelector } from "./ToolPermissionSelector.js";

interface ChatScreenContentProps {
  activePermissionRequest: ActivePermissionRequest | null;
  activeQuizQuestion: ActiveQuizQuestion | null;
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
  assistant?: AssistantConfig;
  wasInterrupted: boolean;
  handleFileAttached: (filePath: string, content: string) => void;
  isInputDisabled: boolean;
  isRemoteMode: boolean;
  onImageInClipboardChange?: (hasImage: boolean) => void;
  onShowEditSelector?: () => void;
  onRefreshScreen?: () => void;
  typedAtPrompt?: string;
  handleTypeAtPrompt?: (text: string) => void;
  handleTypingChange?: (typing: boolean) => void;
}

export const ChatScreenContent: React.FC<ChatScreenContentProps> = ({
  activePermissionRequest,
  activeQuizQuestion,
  handleToolPermissionResponse,
  handleQuizAnswer,
  handleUserMessage,
  isWaitingForResponse,
  isCompacting,
  inputMode,
  handleInterrupt,
  assistant,
  wasInterrupted,
  handleFileAttached,
  isInputDisabled,
  isRemoteMode,
  onImageInClipboardChange,
  onShowEditSelector,
  onRefreshScreen,
  typedAtPrompt,
  handleTypeAtPrompt,
  handleTypingChange,
}) => {
  // First: a request on screen stays there until it is answered
  // (requestToShow), also when the main agent asks a question meanwhile
  if (activePermissionRequest) {
    return (
      <ToolPermissionSelector
        // The next request starts at the first choice
        key={activePermissionRequest.requestId}
        toolName={activePermissionRequest.toolName}
        toolArgs={activePermissionRequest.toolArgs}
        requestId={activePermissionRequest.requestId}
        toolCallPreview={activePermissionRequest.toolCallPreview}
        hasDynamicEvaluation={activePermissionRequest.hasDynamicEvaluation}
        subagent={activePermissionRequest.subagent}
        waiting={activePermissionRequest.waiting}
        onType={handleTypeAtPrompt}
        onResponse={handleToolPermissionResponse}
      />
    );
  }

  if (activeQuizQuestion) {
    return (
      <QuizPrompt
        // A new question set starts with a fresh prompt
        key={activeQuizQuestion.requestId}
        set={activeQuizQuestion.set}
        requestId={activeQuizQuestion.requestId}
        onAnswer={handleQuizAnswer}
      />
    );
  }

  return (
    <UserInput
      onSubmit={handleUserMessage}
      isWaitingForResponse={isWaitingForResponse}
      isCompacting={isCompacting}
      inputMode={inputMode}
      onInterrupt={handleInterrupt}
      assistant={assistant}
      wasInterrupted={wasInterrupted}
      onFileAttached={handleFileAttached}
      disabled={isInputDisabled}
      isRemoteMode={isRemoteMode}
      onImageInClipboardChange={onImageInClipboardChange}
      onShowEditSelector={onShowEditSelector}
      onRefreshScreen={onRefreshScreen}
      initialText={typedAtPrompt}
      onTypingChange={handleTypingChange}
    />
  );
};
