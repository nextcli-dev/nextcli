import { Box, type DOMElement, Text, useBoxMetrics } from "ink";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ToolPermissionServiceState } from "src/services/ToolPermissionService.js";

import { clearLastResponseUsage } from "../context/lastUsage.js";
import { useServices } from "../hooks/useService.js";
import {
  ApiClientServiceState,
  AuthServiceState,
  ConfigServiceState,
  MCPServiceState,
  ModelServiceState,
  UpdateServiceState,
} from "../services/types.js";
import { getCurrentSession, getTotalSessionCost } from "../session.js";
import { dropSubagents } from "../subagent/background.js";
import { subagentCost } from "../subagent/usage.js";
import { movableToolEvents } from "../util/cli.js";
import { logger } from "../util/logger.js";

import { ActionStatus } from "./components/ActionStatus.js";
import { BottomStatusBar } from "./components/BottomStatusBar.js";
import { ResourceDebugBar } from "./components/ResourceDebugBar.js";
import { ScreenContent } from "./components/ScreenContent.js";
import { StaticChatContent } from "./components/StaticChatContent.js";
import { BottomSectionContext } from "./context/BottomSectionContext.js";
import { useNavigation } from "./context/NavigationContext.js";
import { useChat } from "./hooks/useChat.js";
import { useContextPercentage } from "./hooks/useContextPercentage.js";
import { useMessageRenderer } from "./hooks/useMessageRenderer.js";
import { useTerminalSize } from "./hooks/useTerminalSize.js";
import { useIntroMessage, useSelectors } from "./hooks/useTUIChatHooks.js";
import { SubagentPanel } from "./subagents/SubagentPanel.js";

interface TUIChatProps {
  // Remote mode props
  remoteUrl?: string;

  // Local mode props - now optional since we'll get them from services
  configPath?: string;
  initialPrompt?: string;
  resume?: boolean;
  fork?: string;
  additionalRules?: string[];
  additionalPrompts?: string[];
}

// Helper function to load and set session
export async function loadAndSetSession(
  sessionId: string,
  closeCurrentScreen: () => void,
  setChatHistory: (history: any) => void,
  setShowIntroMessage: (show: boolean) => void,
) {
  try {
    // Close the session selector
    closeCurrentScreen();

    // Makes it the current session, so later saves go to its file
    const { loadOrCreateSessionById } = await import("../session.js");
    const session = loadOrCreateSessionById(sessionId);

    // Their reports belong to the chat we just left. Each transcript is saved
    // there.
    dropSubagents();

    // The previous call's usage belongs to the chat we just left
    clearLastResponseUsage();
    setChatHistory(session.history);

    // Clear the intro message since we're now showing a resumed session
    setShowIntroMessage(false);
  } catch (error) {
    console.error("Error loading session:", error);
  }
}

// Custom hook to manage services
function useTUIChatServices(remoteUrl?: string) {
  const isRemoteMode = useMemo(() => !!remoteUrl, [remoteUrl]);

  const { services, allReady: allServicesReady } = useServices<{
    auth: AuthServiceState;
    config: ConfigServiceState;
    model: ModelServiceState;
    mcp: MCPServiceState;
    apiClient: ApiClientServiceState;
    update: UpdateServiceState;
    toolPermissions: ToolPermissionServiceState;
  }>([
    "auth",
    "config",
    "model",
    "mcp",
    "apiClient",
    "update",
    "toolPermissions",
  ]);

  return { services, allServicesReady, isRemoteMode };
}

// Organization names are no longer available (Hub integration removed)
function useOrganizationName(_organizationId?: string): string | undefined {
  const organizationName = undefined;

  return organizationName;
}

// Custom hook for chat handlers
function useChatHandlers(
  setShowIntroMessage: (show: boolean) => void,
  setStaticRefreshTrigger: React.Dispatch<React.SetStateAction<number>>,
) {
  // Temporary refs to avoid circular dependency
  const resetChatHistoryRef = useRef<(() => void) | null>(null);

  // Handle clearing chat and resetting intro message
  const handleClear = useCallback(() => {
    setShowIntroMessage(true);
    // Trigger static content refresh by incrementing the trigger
    setStaticRefreshTrigger((prev) => prev + 1);
  }, [setShowIntroMessage, setStaticRefreshTrigger]);

  // Service reload handlers - these will trigger reactive updates
  const handleReload = useCallback(async () => {
    // Services will automatically update the UI when they reload
    // We just need to reset chat history, intro message, and clear the screen
    if (resetChatHistoryRef.current) {
      resetChatHistoryRef.current();
    }
    setShowIntroMessage(false);
    // Clear through <Static>'s refresh, so Ink's frame stays in step
    setStaticRefreshTrigger((prev) => prev + 1);
  }, [setShowIntroMessage, setStaticRefreshTrigger]);

  return {
    handleClear,
    handleReload,
    resetChatHistoryRef,
  };
}

const TUIChat: React.FC<TUIChatProps> = ({
  remoteUrl,
  configPath,
  initialPrompt,
  resume,
  fork,
  additionalRules,
  additionalPrompts,
  // ESLint 10 reports complexity at the arrow, so the directive goes here.
  // eslint-disable-next-line complexity
}) => {
  // Use custom hook for services
  const { services, allServicesReady, isRemoteMode } =
    useTUIChatServices(remoteUrl);

  // Keep the frame below the terminal height. Ink clears and redraws the
  // whole screen on every frame as tall as the terminal; the live part of
  // the chat shrinks to fit instead.
  const { rows } = useTerminalSize();
  const maxRows = Math.max(1, rows - 1);

  // The bottom section can't shrink, so a permission prompt fits its preview
  // into the rows the rest of the section leaves (BottomSectionContext)
  const bottomRef = useRef<DOMElement>(null);
  const { height: bottomHeight } = useBoxMetrics(bottomRef);
  const bottomSection = useMemo(
    () => ({ height: bottomHeight, maxRows }),
    [bottomHeight, maxRows],
  );

  // Use navigation context
  const {
    state: navState,
    navigateTo,
    closeCurrentScreen,
    isScreenActive,
  } = useNavigation();

  // Use intro message hook
  const [showIntroMessage, setShowIntroMessage] = useIntroMessage(
    isRemoteMode,
    services,
    allServicesReady,
  );

  // State to trigger static content refresh for /clear command
  const [staticRefreshTrigger, setStaticRefreshTrigger] = useState(0);
  // Ctrl+L: the same reprint, but it keeps the terminal's scrollback
  const [redrawTrigger, setRedrawTrigger] = useState(0);

  // Use chat handlers hook
  const { handleClear, handleReload, resetChatHistoryRef } = useChatHandlers(
    setShowIntroMessage,
    setStaticRefreshTrigger,
  );

  // State for diff content overlay
  const [diffContent, setDiffContent] = useState<string>("");

  // State for temporary status message
  const [statusMessage, setStatusMessage] = useState<string>("");

  // Handler to show diff overlay
  const handleShowDiff = useCallback(
    (content: string) => {
      setDiffContent(content);
      navigateTo("diff");
    },
    [navigateTo],
  );

  // Handler to show temporary status message
  const handleShowStatusMessage = useCallback((message: string) => {
    setStatusMessage(message);
    // Clear after 3 seconds
    setTimeout(() => {
      setStatusMessage("");
    }, 3000);
  }, []);

  const {
    chatHistory,
    setChatHistory,
    isWaitingForResponse,
    responseStartTime,
    isCompacting,
    compactionStartTime,
    inputMode,
    activePermissionRequest,
    permissionRequests,
    activeQuizQuestion,
    typedAtPrompt,
    wasInterrupted,
    queuedMessages,
    handleTypingChange,
    handleTypeAtPrompt,
    inTurn,
    handleUserMessage,
    handleInterrupt,
    handleFileAttached,
    resetChatHistory,
    handleEditMessage,
    handleRestore,
    handleToolPermissionResponse,
    handleQuizAnswer,
  } = useChat({
    assistant: services.config?.config || undefined,
    model: services.model?.model || undefined,
    llmApi: services.model?.llmApi || undefined,
    initialPrompt,
    resume,
    fork,
    additionalRules,
    additionalPrompts,
    onShowConfigSelector: () => navigateTo("config"),
    onShowModelSelector: () => navigateTo("model"),
    onShowMCPSelector: () => navigateTo("mcp"),
    onShowUpdateSelector: () => navigateTo("update"),
    onShowSessionSelector: () => navigateTo("session"),
    onShowJobsSelector: () => navigateTo("jobs"),
    onShowExportSelector: () => navigateTo("export"),
    onShowRestore: (fromIndex) => navigateTo("restore", { fromIndex }),
    onReload: handleReload,
    onClear: handleClear,
    onRefreshStatic: () => setStaticRefreshTrigger((prev) => prev + 1),
    // Remote mode configuration
    isRemoteMode,
    remoteUrl,
    onShowDiff: handleShowDiff,
    onShowStatusMessage: handleShowStatusMessage,
    canWake: isScreenActive("chat") || isScreenActive("jobs"),
  });

  // Update ref after useChat returns
  useEffect(() => {
    resetChatHistoryRef.current = resetChatHistory;
  }, [resetChatHistory]);

  // Memoize the chat history conversion to avoid expensive recalculation on every render

  // Calculate context percentage
  const contextData = useContextPercentage({
    chatHistory,
    model: services.model?.model || undefined,
    mode: services?.toolPermissions?.currentMode ?? "normal",
    isRemoteMode,
    isStreaming: isWaitingForResponse,
  });

  const { renderMessage } = useMessageRenderer();

  const { handleConfigSelect, handleModelSelect } = useSelectors(
    configPath,
    setChatHistory,
    handleClear,
    setStaticRefreshTrigger,
  );

  // Session selection handler
  const handleSessionSelect = useCallback(
    async (sessionId: string) => {
      await loadAndSetSession(
        sessionId,
        closeCurrentScreen,
        setChatHistory,
        setShowIntroMessage,
      );
    },
    [closeCurrentScreen, setChatHistory, setShowIntroMessage],
  );

  // Export session handler
  const handleExportSession = useCallback(
    async (sessionId: string) => {
      try {
        const { loadSessionById } = await import("../session.js");
        const fs = await import("fs");
        const path = await import("path");

        const session = loadSessionById(sessionId);
        if (!session) {
          setChatHistory((prev) => [
            ...prev,
            {
              message: {
                role: "system",
                content: `Failed to export: Session ${sessionId} not found`,
              },
              contextItems: [],
            },
          ]);
          closeCurrentScreen();
          return;
        }

        const exportPayload = {
          version: 1,
          exportedAt: new Date().toISOString(),
          session,
        };

        const defaultPath = path.join(
          process.cwd(),
          `continue-session-${session.sessionId}.json`,
        );
        const jsonOutput = JSON.stringify(exportPayload, null, 2);
        fs.writeFileSync(defaultPath, jsonOutput, "utf-8");

        setChatHistory((prev) => [
          ...prev,
          {
            message: {
              role: "system",
              content: `Session exported to ${defaultPath}`,
            },
            contextItems: [],
          },
        ]);
        closeCurrentScreen();
      } catch (error: any) {
        setChatHistory((prev) => [
          ...prev,
          {
            message: {
              role: "system",
              content: `Failed to export session: ${error.message}`,
            },
            contextItems: [],
          },
        ]);
        closeCurrentScreen();
      }
    },
    [closeCurrentScreen, setChatHistory],
  );

  // Determine if input should be disabled
  // Allow input even when services are loading, but disable for UI overlays
  const isInputDisabled =
    navState.currentScreen !== "chat" ||
    !!activePermissionRequest ||
    !!activeQuizQuestion;

  // Check if verbose mode is enabled for resource debugging
  const isVerboseMode = useMemo(() => logger.isLevelEnabled("debug"), []);

  // State for image in clipboard status
  const [hasImageInClipboard, setHasImageInClipboard] = useState(false);

  // Fetch organization name based on auth state
  const organizationName = useOrganizationName(services.auth?.organizationId);

  // How many running tool calls Ctrl+B can move to the background
  const [movableTools, setMovableTools] = useState(0);

  useEffect(() => {
    const handleStarted = () => setMovableTools((count) => count + 1);
    const handleEnded = () => setMovableTools((count) => count - 1);

    movableToolEvents.on("started", handleStarted);
    movableToolEvents.on("ended", handleEnded);

    return () => {
      movableToolEvents.off("started", handleStarted);
      movableToolEvents.off("ended", handleEnded);
    };
  }, []);

  return (
    <Box flexDirection="column" maxHeight={maxRows}>
      {/* Chat history - takes up all available space above input */}
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {/* Debug component - comment out when not needed */}
        {/* {!isRemoteMode && (
          <ServiceDebugger
            services={services}
            loading={servicesLoading}
            error={servicesError}
            allReady={allServicesReady}
            servicesLoading={servicesLoading}
            servicesError={servicesError}
          />
        )} */}

        {/* Chat content with intro message and messages in static container */}
        <StaticChatContent
          showIntroMessage={showIntroMessage && !isRemoteMode}
          config={services.config?.config || undefined}
          model={services.model?.model || undefined}
          mcpService={services.mcp?.mcpService || undefined}
          organizationName={organizationName}
          chatHistory={chatHistory}
          queuedMessages={queuedMessages}
          renderMessage={renderMessage}
          refreshTrigger={staticRefreshTrigger}
          redrawTrigger={redrawTrigger}
          isTurnRunning={isWaitingForResponse || isCompacting}
        />
      </Box>

      {/* Fixed bottom section */}
      <Box ref={bottomRef} flexDirection="column" flexShrink={0}>
        {/* Status */}
        <ActionStatus
          visible={isWaitingForResponse && !!responseStartTime}
          startTime={responseStartTime || 0}
          message=""
          showSpinner={true}
          additionalHint={movableTools > 0 ? "ctrl+b to background" : undefined}
        />

        {/* Compaction Status */}
        <ActionStatus
          visible={isCompacting && !!compactionStartTime}
          startTime={compactionStartTime || 0}
          message="Compacting history"
          showSpinner={true}
          loadingColor="grey"
        />

        {/* Temporary status message */}
        {statusMessage && (
          <Box paddingX={1} paddingY={0}>
            <Text color="green">{statusMessage}</Text>
          </Box>
        )}

        {isScreenActive("chat") && (
          <SubagentPanel permissionRequests={permissionRequests} />
        )}

        {/* All screen-specific content */}
        <BottomSectionContext.Provider value={bottomSection}>
          <ScreenContent
            isScreenActive={isScreenActive}
            services={services}
            // These go on after their screen is closed
            handleConfigSelect={(config) =>
              inTurn(() => handleConfigSelect(config))
            }
            handleModelSelect={(model) =>
              inTurn(() => handleModelSelect(model))
            }
            handleSessionSelect={(sessionId) =>
              inTurn(() => handleSessionSelect(sessionId))
            }
            handleExportSession={handleExportSession}
            handleReload={handleReload}
            closeCurrentScreen={closeCurrentScreen}
            activePermissionRequest={activePermissionRequest}
            permissionRequests={permissionRequests}
            activeQuizQuestion={activeQuizQuestion}
            typedAtPrompt={typedAtPrompt}
            handleTypeAtPrompt={handleTypeAtPrompt}
            handleTypingChange={handleTypingChange}
            handleToolPermissionResponse={handleToolPermissionResponse}
            handleQuizAnswer={handleQuizAnswer}
            handleUserMessage={handleUserMessage}
            isWaitingForResponse={isWaitingForResponse}
            isCompacting={isCompacting}
            inputMode={inputMode}
            handleInterrupt={handleInterrupt}
            handleFileAttached={handleFileAttached}
            isInputDisabled={isInputDisabled}
            wasInterrupted={wasInterrupted}
            isRemoteMode={isRemoteMode}
            onImageInClipboardChange={setHasImageInClipboard}
            diffContent={diffContent}
            chatHistory={chatHistory}
            handleEditMessage={handleEditMessage}
            onShowEditSelector={() => navigateTo("edit")}
            onRefreshScreen={() => setRedrawTrigger((prev) => prev + 1)}
            restoreFromIndex={
              navState.currentScreen === "restore"
                ? navState.screenData?.fromIndex
                : undefined
            }
            handleRestore={(plan, mode) => void handleRestore(plan, mode)}
            onShowRestore={(fromIndex) => navigateTo("restore", { fromIndex })}
          />
        </BottomSectionContext.Provider>

        {/* Resource debug bar - only in verbose mode */}
        {isVerboseMode && !isRemoteMode && (
          <ResourceDebugBar visible={navState.currentScreen === "chat"} />
        )}

        {/* Bottom status bar */}
        <BottomStatusBar
          currentMode={services?.toolPermissions?.currentMode ?? "normal"}
          remoteUrl={remoteUrl}
          isRemoteMode={isRemoteMode}
          services={services}
          navState={navState}
          navigateTo={navigateTo}
          closeCurrentScreen={closeCurrentScreen}
          contextUsage={contextData ?? undefined}
          hasImageInClipboard={hasImageInClipboard}
          isVerboseMode={isVerboseMode}
          totalCost={getTotalSessionCost()}
          subagentCost={subagentCost(getCurrentSession().sessionId)}
        />
      </Box>
    </Box>
  );
};

export { TUIChat };
