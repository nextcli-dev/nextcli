import { Box, type DOMElement, Text, useApp, useBoxMetrics } from "ink";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { attachCommands } from "../../attach/commands.js";
import type { ServeClient } from "../../attach/serveClient.js";
import type { SlashCommand } from "../../commands/commands.js";
import type { ServeSnapshot } from "../../session.js";
import { RestoreSelectorView } from "../../undo/RestoreSelector.js";
import { logger } from "../../util/logger.js";
import { ActionStatus } from "../components/ActionStatus.js";
import { QuizPrompt } from "../components/QuizPrompt.js";
import { StaticChatContent } from "../components/StaticChatContent.js";
import { ToolPermissionSelector } from "../components/ToolPermissionSelector.js";
import { BottomSectionContext } from "../context/BottomSectionContext.js";
import { DiffViewer } from "../DiffViewer.js";
import { EditMessageSelector } from "../EditMessageSelector.js";
import { useMessageRenderer } from "../hooks/useMessageRenderer.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { JobsSelectorView } from "../JobsSelector.js";
import { SubagentPanelView } from "../subagents/SubagentPanel.js";
import { UserInput } from "../UserInput.js";

import { AttachStatusBar } from "./AttachStatusBar.js";
import { CommandScreen } from "./CommandScreen.js";
import { useAttachChat } from "./useAttachChat.js";

type AttachScreen = "chat" | "jobs" | "diff" | "edit";

const ATTACH_SLASH_COMMANDS: SlashCommand[] = Object.entries(
  attachCommands,
).map(([name, description]) => ({ name, description, category: "system" }));

interface AttachActiveScreenProps {
  screen: AttachScreen;
  diffContent: string;
  chat: ReturnType<typeof useAttachChat>;
  onCloseScreen: () => void;
  onRefreshScreen: () => void;
  onShowEdit: () => void;
  searchFiles: NonNullable<
    React.ComponentProps<typeof UserInput>["searchFiles"]
  >;
  refreshFiles: NonNullable<
    React.ComponentProps<typeof UserInput>["refreshFiles"]
  >;
}

const AttachActiveScreen: React.FC<AttachActiveScreenProps> = ({
  screen,
  diffContent,
  chat,
  onCloseScreen,
  onRefreshScreen,
  onShowEdit,
  searchFiles,
  refreshFiles,
}) => {
  const { snapshot, activePermissionRequest, commandScreen } = chat;
  const question = snapshot?.pendingQuestion;
  if (screen === "diff") {
    return <DiffViewer diffContent={diffContent} onClose={onCloseScreen} />;
  }
  if (screen === "jobs") {
    return (
      <JobsSelectorView
        subagents={snapshot?.subagents ?? []}
        approvalsWaiting={chat.permissionRequests.length}
        onStopSubagent={chat.handleStopSubagent}
        onStopAllSubagents={chat.handleStopAllSubagents}
        onCancel={onCloseScreen}
      />
    );
  }
  if (activePermissionRequest) {
    return (
      <ToolPermissionSelector
        key={activePermissionRequest.requestId}
        toolName={activePermissionRequest.toolName}
        toolArgs={activePermissionRequest.toolArgs}
        requestId={activePermissionRequest.requestId}
        toolCallPreview={activePermissionRequest.toolCallPreview}
        hasDynamicEvaluation={activePermissionRequest.hasDynamicEvaluation}
        subagent={activePermissionRequest.subagent}
        waiting={activePermissionRequest.waiting}
        onType={chat.handleTypeAtPrompt}
        onResponse={chat.handleToolPermissionResponse}
      />
    );
  }
  if (question) {
    return (
      <QuizPrompt
        key={`${question.requestId}:${chat.questionAttempt}`}
        {...question}
        onAnswer={chat.handleQuestion}
      />
    );
  }
  const { restore } = chat;
  if (restore) {
    return (
      <RestoreSelectorView
        key={restore.id}
        chatHistory={restore.history}
        fromIndex={restore.fromIndex}
        loadPlan={() => chat.previewUndo(restore.id)}
        onCancel={chat.cancelRestore}
        onConfirm={chat.confirmRestore}
      />
    );
  }
  if (commandScreen) {
    return (
      <CommandScreen
        screen={commandScreen}
        onClose={chat.closeCommand}
        onSelect={chat.handleCommand}
      />
    );
  }
  if (screen === "edit") {
    const history = snapshot?.session.history ?? [];
    const undoChoices = snapshot?.undo?.choices ?? [];
    return (
      <EditMessageSelector
        chatHistory={history}
        onEdit={(messageIndex, newContent) => {
          void chat
            .handleEditMessage(messageIndex, newContent)
            .then((result) => {
              if (result === "close") onCloseScreen();
            });
        }}
        onExit={onCloseScreen}
        canRestore={(index) =>
          (snapshot?.subagents ?? []).every((s) => s.state !== "running") &&
          undoChoices.some((choice) => choice.fromIndex === index)
        }
        onRestore={(index) => {
          chat.startRestore(index);
          onCloseScreen();
        }}
      />
    );
  }
  return (
    <UserInput
      onSubmit={chat.handleUserMessage}
      isWaitingForResponse={snapshot?.isProcessing ?? false}
      isCompacting={snapshot?.isCompacting}
      inputMode={true}
      onInterrupt={chat.handleInterrupt}
      onCycleModes={() => chat.handleCommand("mode", "cycle")}
      wasInterrupted={false}
      disabled={false}
      localFeatures={false}
      hostInput={true}
      searchFiles={searchFiles}
      refreshFiles={refreshFiles}
      slashCommands={ATTACH_SLASH_COMMANDS}
      placeholder="Ask anything, @ for context, / for slash commands, ! for shell mode"
      onShowEditSelector={onShowEdit}
      onRefreshScreen={onRefreshScreen}
      initialText={chat.typedAtPrompt}
      onTypingChange={chat.handleTypingChange}
    />
  );
};

export interface AttachChatProps {
  client: ServeClient;
  initialState?: ServeSnapshot;
  initialPrompt?: string;
  pollIntervalMs?: number;
  onExit?: () => void;
}

export const AttachChat: React.FC<AttachChatProps> = ({
  client,
  initialState,
  initialPrompt,
  pollIntervalMs,
  onExit,
}) => {
  const { exit } = useApp();
  const { rows } = useTerminalSize();
  const maxRows = Math.max(1, rows - 1);

  const bottomRef = useRef<DOMElement>(null);
  const { height: bottomHeight } = useBoxMetrics(bottomRef);
  const bottomSection = useMemo(
    () => ({ height: bottomHeight, maxRows }),
    [bottomHeight, maxRows],
  );

  const [screen, setScreen] = useState<AttachScreen>("chat");
  const [diffContent, setDiffContent] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [redrawTrigger, setRedrawTrigger] = useState(0);
  const statusTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    return () => {
      if (statusTimerRef.current) {
        clearTimeout(statusTimerRef.current);
      }
    };
  }, []);

  const handleShowStatusMessage = useCallback((message: string) => {
    setStatusMessage(message);
    if (statusTimerRef.current) {
      clearTimeout(statusTimerRef.current);
    }
    statusTimerRef.current = setTimeout(() => {
      setStatusMessage("");
      statusTimerRef.current = null;
    }, 3000);
  }, []);

  const handleShowDiff = useCallback((diff: string) => {
    setDiffContent(diff);
    setScreen("diff");
  }, []);

  const handleShowJobs = useCallback(() => {
    setScreen("jobs");
  }, []);

  const closeScreen = useCallback(() => {
    setScreen("chat");
  }, []);

  const handleExit = useCallback(() => {
    if (onExit) {
      onExit();
      return;
    }
    exit();
  }, [exit, onExit]);

  const searchFiles = useCallback(
    async (filter: string) => {
      const { files, error } = await client.searchFiles(filter);
      if (error) throw new Error(error);
      return files.map((file) => ({
        ...file,
        positions: file.positions ? new Set(file.positions) : undefined,
      }));
    },
    [client],
  );
  const refreshFiles = useCallback(async () => {
    await client.refreshFiles();
  }, [client]);

  const chat = useAttachChat({
    client,
    initialState,
    initialPrompt,
    pollIntervalMs,
    onShowDiff: handleShowDiff,
    onShowJobs: handleShowJobs,
    onShowStatusMessage: handleShowStatusMessage,
    onExit: handleExit,
  });
  const {
    snapshot,
    connectionError,
    responseStartTime,
    compactionStartTime,
    permissionRequests,
  } = chat;

  const { renderMessage } = useMessageRenderer();
  const isVerboseMode = useMemo(() => logger.isLevelEnabled("debug"), []);

  const chatHistory = snapshot?.session.history ?? [];
  const sessionId = snapshot?.session.sessionId;
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const historyKey = chatHistory
    .map((item) =>
      typeof item.message.content === "string"
        ? `${item.message.role}:${item.message.content}`
        : `${item.message.role}:parts`,
    )
    .join("\n");
  const previous = useRef({
    sessionId,
    length: chatHistory.length,
    historyKey,
  });
  useEffect(() => {
    const last = previous.current;
    if (
      last.sessionId &&
      (last.sessionId !== sessionId ||
        last.length > chatHistory.length ||
        (last.length === chatHistory.length && last.historyKey !== historyKey))
    ) {
      setRefreshTrigger((value) => value + 1);
    }
    previous.current = {
      sessionId,
      length: chatHistory.length,
      historyKey,
    };
  }, [sessionId, chatHistory.length, historyKey]);
  const isProcessing = snapshot?.isProcessing ?? false;
  const isCompacting = snapshot?.isCompacting ?? false;
  const messageQueueLength = snapshot?.messageQueueLength ?? 0;
  const subagents = snapshot?.subagents ?? [];
  const subagentCost = useMemo(
    () => subagents.reduce((sum, s) => sum + s.cost, 0),
    [subagents],
  );
  const queueHint =
    messageQueueLength > 0 ? `${messageQueueLength} queued` : undefined;

  return (
    <Box flexDirection="column" maxHeight={maxRows}>
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        <StaticChatContent
          showIntroMessage={false}
          chatHistory={chatHistory}
          renderMessage={renderMessage}
          refreshTrigger={refreshTrigger}
          redrawTrigger={redrawTrigger}
          isTurnRunning={isProcessing || isCompacting}
        />
      </Box>

      <Box ref={bottomRef} flexDirection="column" flexShrink={0}>
        <ActionStatus
          visible={isProcessing && !!responseStartTime}
          startTime={responseStartTime || 0}
          message=""
          showSpinner={true}
          additionalHint={queueHint}
        />

        <ActionStatus
          visible={isCompacting && !!compactionStartTime}
          startTime={compactionStartTime || 0}
          message="Compacting history"
          showSpinner={true}
          loadingColor="grey"
        />

        {connectionError && (
          <Box paddingX={1}>
            <Text color="red">{connectionError}</Text>
          </Box>
        )}

        {statusMessage && (
          <Box paddingX={1}>
            <Text color="yellow">{statusMessage}</Text>
          </Box>
        )}

        {screen === "chat" && !chat.commandScreen && (
          <SubagentPanelView
            subagents={subagents}
            permissionRequests={permissionRequests}
          />
        )}

        <BottomSectionContext.Provider value={bottomSection}>
          <AttachActiveScreen
            screen={screen}
            diffContent={diffContent}
            chat={chat}
            searchFiles={searchFiles}
            refreshFiles={refreshFiles}
            onCloseScreen={closeScreen}
            onShowEdit={() => setScreen("edit")}
            onRefreshScreen={() => setRedrawTrigger((prev) => prev + 1)}
          />
        </BottomSectionContext.Provider>

        <AttachStatusBar
          mode={snapshot?.mode ?? "normal"}
          workspaceDirectory={snapshot?.session.workspaceDirectory}
          serveUrl={client.baseUrl}
          modelTitle={snapshot?.modelTitle}
          contextUsage={snapshot?.context ?? undefined}
          totalCost={snapshot?.session.usage?.totalCost}
          subagentCost={subagentCost}
          isVerboseMode={isVerboseMode}
          disconnected={!!connectionError}
        />
      </Box>
    </Box>
  );
};
