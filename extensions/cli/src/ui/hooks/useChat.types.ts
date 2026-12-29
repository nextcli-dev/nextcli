import type { Session } from "@nextcli/chat-contracts";
import { AssistantUnrolled, ModelConfig } from "@nextcli/config-yaml";
import { BaseLlmApi } from "@nextcli/openai-adapters";

import { QuestionRequestedEvent } from "../../services/QuizService.js";
import { ToolCallPreview } from "../../tools/types.js";

export interface UseChatProps {
  assistant?: AssistantUnrolled;
  model?: ModelConfig;
  llmApi?: BaseLlmApi;
  initialPrompt?: string;
  resume?: boolean;
  fork?: string;
  additionalRules?: string[];
  additionalPrompts?: string[];
  onShowConfigSelector: () => void;
  onShowMCPSelector: () => void;
  onShowUpdateSelector: () => void;
  onShowModelSelector?: () => void;
  onShowSessionSelector?: () => void;
  onShowJobsSelector?: () => void;
  onShowExportSelector?: () => void;
  onShowRestore?: (fromIndex: number) => void;
  onReload?: () => Promise<void>;
  onClear?: () => void;
  onRefreshStatic?: () => void;
  // Remote mode props
  isRemoteMode?: boolean;
  remoteUrl?: string;
  onShowDiff?: (diffContent: string) => void;
  onShowStatusMessage?: (message: string) => void;
}

export interface AttachedFile {
  path: string;
  content: string;
}

export interface ActivePermissionRequest {
  toolName: string;
  toolArgs: any;
  requestId: string;
  toolCallPreview?: ToolCallPreview[];
  hasDynamicEvaluation?: boolean;
  /** The subagent that asks, when it isn't the main session */
  subagent?: string;
  /** How many calls wait for approval, this one included */
  waiting?: number;
}

export type ActiveQuizQuestion = QuestionRequestedEvent;

export interface RemoteServerState {
  session: Session;
  isProcessing: boolean;
  messageQueueLength: number;
  pendingPermission?: {
    toolName: string;
    toolArgs: any;
    requestId: string;
    toolCallPreview?: any[];
  };
}

export interface SlashCommandResult {
  output?: string;
  exit?: boolean;
  newInput?: string;
  clear?: boolean;
  openConfigSelector?: boolean;
  openModelSelector?: boolean;
  openMcpSelector?: boolean;
  openUpdateSelector?: boolean;
  openSessionSelector?: boolean;
  openJobsSelector?: boolean;
  openExportSelector?: boolean;
  compact?: boolean;
  diffContent?: string;
  undo?: boolean;
  redo?: boolean;
}
