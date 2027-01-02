import { Box, type DOMElement, Text, useApp, useBoxMetrics } from "ink";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { ServeClient } from "../../attach/serveClient.js";
import type { SlashCommand } from "../../commands/commands.js";
import type { ServeSnapshot } from "../../session.js";
import { logger } from "../../util/logger.js";
import { ActionStatus } from "../components/ActionStatus.js";
import { StaticChatContent } from "../components/StaticChatContent.js";
import { ToolPermissionSelector } from "../components/ToolPermissionSelector.js";
import { BottomSectionContext } from "../context/BottomSectionContext.js";
import { DiffViewer } from "../DiffViewer.js";
import { useMessageRenderer } from "../hooks/useMessageRenderer.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { JobsSelectorView } from "../JobsSelector.js";
import { SubagentPanelView } from "../subagents/SubagentPanel.js";
import { UserInput } from "../UserInput.js";

import { AttachStatusBar } from "./AttachStatusBar.js";
import { useAttachChat } from "./useAttachChat.js";

type AttachScreen = "chat" | "jobs" | "diff";

const ATTACH_SLASH_COMMANDS: SlashCommand[] = [
  {
    name: "jobs",
    description: "View or stop background subagents",
    category: "system",
  },
  {
    name: "diff",
    description: "Show git diff against main branch",
    category: "system",
  },
  {
    name: "exit",
    description: "Shut down the serve session and exit",
    category: "system",
  },
];

interface AttachActiveScreenProps {
  screen: AttachScreen;
  diffContent: string;
  subagents: ServeSnapshot["subagents"];
  permissionRequests: ReturnType<typeof useAttachChat>["permissionRequests"];
  activePermissionRequest: ReturnType<
    typeof useAttachChat
  >["activePermissionRequest"];
  isProcessing: boolean;
  isCompacting: boolean;
  typedAtPrompt: string;
  onCloseScreen: () => void;
  onStopSubagent: (id: string) => void;
  onStopAllSubagents: () => void;
  onTypeAtPrompt: (text: string) => void;
  onTypingChange: (typing: boolean) => void;
  onToolPermissionResponse: (
    requestId: string,
    approved: boolean,
    createPolicy?: boolean,
    stopStream?: boolean,
  ) => void;
  onUserMessage: (message: string) => void;
  onInterrupt: () => void;
  onRefreshScreen: () => void;
}

const AttachActiveScreen: React.FC<AttachActiveScreenProps> = ({
  screen,
  diffContent,
  subagents,
  permissionRequests,
  activePermissionRequest,
  isProcessing,
  isCompacting,
  typedAtPrompt,
  onCloseScreen,
  onStopSubagent,
  onStopAllSubagents,
  onTypeAtPrompt,
  onTypingChange,
  onToolPermissionResponse,
  onUserMessage,
  onInterrupt,
  onRefreshScreen,
}) => {
  if (screen === "diff") {
    return <DiffViewer diffContent={diffContent} onClose={onCloseScreen} />;
  }
  if (screen === "jobs") {
    return (
      <JobsSelectorView
        subagents={subagents}
        approvalsWaiting={permissionRequests.length}
        onStopSubagent={onStopSubagent}
        onStopAllSubagents={onStopAllSubagents}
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
        onType={onTypeAtPrompt}
        onResponse={onToolPermissionResponse}
      />
    );
  }
  return (
    <UserInput
      onSubmit={onUserMessage}
      isWaitingForResponse={isProcessing}
      isCompacting={isCompacting}
      inputMode={true}
      onInterrupt={onInterrupt}
      wasInterrupted={false}
      disabled={false}
      localFeatures={false}
      slashCommands={ATTACH_SLASH_COMMANDS}
      placeholder="Ask anything, / for commands (/jobs, /diff, /exit)"
      onRefreshScreen={onRefreshScreen}
      initialText={typedAtPrompt}
      onTypingChange={onTypingChange}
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

  const {
    snapshot,
    connectionError,
    responseStartTime,
    compactionStartTime,
    permissionRequests,
    activePermissionRequest,
    typedAtPrompt,
    handleTypingChange,
    handleTypeAtPrompt,
    handleUserMessage,
    handleToolPermissionResponse,
    handleInterrupt,
    handleStopSubagent,
    handleStopAllSubagents,
  } = useAttachChat({
    client,
    initialState,
    initialPrompt,
    pollIntervalMs,
    onShowDiff: handleShowDiff,
    onShowJobs: handleShowJobs,
    onShowStatusMessage: handleShowStatusMessage,
    onExit: handleExit,
  });

  const { renderMessage } = useMessageRenderer();
  const isVerboseMode = useMemo(() => logger.isLevelEnabled("debug"), []);

  const chatHistory = snapshot?.session.history ?? [];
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

        {screen === "chat" && (
          <SubagentPanelView
            subagents={subagents}
            permissionRequests={permissionRequests}
          />
        )}

        <BottomSectionContext.Provider value={bottomSection}>
          <AttachActiveScreen
            screen={screen}
            diffContent={diffContent}
            subagents={subagents}
            permissionRequests={permissionRequests}
            activePermissionRequest={activePermissionRequest}
            isProcessing={isProcessing}
            isCompacting={isCompacting}
            typedAtPrompt={typedAtPrompt}
            onCloseScreen={closeScreen}
            onStopSubagent={(id) => void handleStopSubagent(id)}
            onStopAllSubagents={() => void handleStopAllSubagents()}
            onTypeAtPrompt={handleTypeAtPrompt}
            onTypingChange={handleTypingChange}
            onToolPermissionResponse={(
              id,
              approved,
              createPolicy,
              stopStream,
            ) =>
              void handleToolPermissionResponse(
                id,
                approved,
                createPolicy,
                stopStream,
              )
            }
            onUserMessage={(msg) => void handleUserMessage(msg)}
            onInterrupt={() => void handleInterrupt()}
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
