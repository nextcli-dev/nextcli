import type { AnswerSet } from "@nextcli/ask-question";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { attachCommands } from "../../attach/commands.js";
import { ServeHttpError, type ServeClient } from "../../attach/serveClient.js";
import type { UndoPreview } from "../../commands/serve.undo.js";
import type { ServeSnapshot } from "../../session.js";
import { BackgroundSubagentState } from "../../subagent/background.js";
import type { RestoreMode } from "../../undo/turnSnapshot.js";
import { formatError } from "../../util/formatError.js";
import { requestToShow } from "../hooks/permissionQueue.js";
import type { ActivePermissionRequest } from "../hooks/useChat.types.js";

import type { CommandScreenState } from "./CommandScreen.js";

export const DEFAULT_POLL_INTERVAL_MS = 250;

export interface UseAttachChatOptions {
  client: ServeClient;
  initialState?: ServeSnapshot;
  initialPrompt?: string;
  pollIntervalMs?: number;
  onShowDiff: (diff: string) => void;
  onShowJobs: () => void;
  onShowStatusMessage: (message: string) => void;
  onExit: () => void;
}

export function useAttachChat({
  client,
  initialState,
  initialPrompt,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onShowDiff,
  onShowJobs,
  onShowStatusMessage,
  onExit,
}: UseAttachChatOptions) {
  const [snapshot, setSnapshot] = useState<ServeSnapshot | null>(
    initialState ?? null,
  );
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [responseStartTime, setResponseStartTime] = useState<number | null>(
    () => (initialState?.isProcessing ? Date.now() : null),
  );
  const [compactionStartTime, setCompactionStartTime] = useState<number | null>(
    () => (initialState?.isCompacting ? Date.now() : null),
  );
  const [answeredIds, setAnsweredIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [isTyping, setIsTyping] = useState(false);
  const [typedAtPrompt, setTypedAtPrompt] = useState("");
  const [commandScreen, setCommandScreen] = useState<CommandScreenState | null>(
    null,
  );
  const [restore, setRestore] = useState<{
    id: string;
    fromIndex: number;
    history: ServeSnapshot["session"]["history"];
  } | null>(null);
  const [questionAttempt, setQuestionAttempt] = useState(0);
  const [polled, setPolled] = useState(false);

  const mountedRef = useRef(true);
  const exitingRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const pendingPollRef = useRef(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const lastRawRef = useRef<string | null>(
    initialState ? JSON.stringify(initialState) : null,
  );
  const shownRequestIdRef = useRef<string | undefined>(undefined);
  const initialPromptSentRef = useRef(false);

  const applySnapshot = useCallback((next: ServeSnapshot) => {
    const raw = JSON.stringify(next);
    setConnectionError(null);
    if (raw !== lastRawRef.current) {
      lastRawRef.current = raw;
      setSnapshot(next);
    }
    setResponseStartTime((prev) =>
      next.isProcessing ? (prev ?? Date.now()) : null,
    );
    setCompactionStartTime((prev) =>
      next.isCompacting ? (prev ?? Date.now()) : null,
    );
    setAnsweredIds((prev) => {
      if (prev.size === 0) return prev;
      const pending = new Set(next.pendingPermissions.map((p) => p.requestId));
      const kept = new Set([...prev].filter((id) => pending.has(id)));
      return kept.size === prev.size ? prev : kept;
    });
  }, []);

  const pollNow = useCallback(async () => {
    if (!mountedRef.current || exitingRef.current) {
      return;
    }
    if (pollInFlightRef.current) {
      pendingPollRef.current = true;
      return;
    }
    pollInFlightRef.current = true;
    const abort = new AbortController();
    pollAbortRef.current = abort;
    try {
      const next = await client.getState(abort.signal, true);
      if (!mountedRef.current || exitingRef.current) return;
      applySnapshot(next);
      setPolled(true);
    } catch (error) {
      if (!mountedRef.current || exitingRef.current) return;
      setConnectionError(
        `Connection error (${client.baseUrl}): ${formatError(error)}`,
      );
    } finally {
      pollInFlightRef.current = false;
      if (pendingPollRef.current && mountedRef.current && !exitingRef.current) {
        pendingPollRef.current = false;
        void pollNow();
      }
    }
  }, [applySnapshot, client]);

  useEffect(() => {
    mountedRef.current = true;
    void pollNow();
    const timer = setInterval(() => {
      void pollNow();
    }, pollIntervalMs);
    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      pollAbortRef.current?.abort();
    };
  }, [pollIntervalMs, pollNow]);

  const permissionRequests: ActivePermissionRequest[] = useMemo(
    () =>
      (snapshot?.pendingPermissions ?? [])
        .filter((p) => !answeredIds.has(p.requestId))
        .map((p) => ({
          toolName: p.toolName,
          toolArgs: p.toolArgs,
          requestId: p.requestId,
          toolCallPreview: p.toolCallPreview,
          hasDynamicEvaluation: p.hasDynamicEvaluation,
          subagent: p.subagent,
        })),
    [answeredIds, snapshot?.pendingPermissions],
  );

  const activePermissionRequest = requestToShow(
    permissionRequests,
    shownRequestIdRef.current,
    { typing: isTyping, questionShown: !!snapshot?.pendingQuestion },
  );
  shownRequestIdRef.current = activePermissionRequest?.requestId;

  const handleTypingChange = useCallback((typing: boolean) => {
    setIsTyping(typing);
    if (!typing) {
      setTypedAtPrompt("");
    }
  }, []);

  const handleTypeAtPrompt = useCallback((text: string) => {
    setTypedAtPrompt(text);
    setIsTyping(true);
  }, []);

  const handleQuestion = async (requestId: string, answers: AnswerSet) => {
    try {
      await client.answerQuestion(requestId, answers);
    } catch (error) {
      // QuizPrompt stops accepting keys once submitted. Remount it for retry.
      if (mountedRef.current) {
        setQuestionAttempt((attempt) => attempt + 1);
        onShowStatusMessage(formatError(error));
      }
    } finally {
      await pollNow();
    }
  };

  const handleCommand = useCallback(
    async (command: string, arg?: string) => {
      setCommandScreen(null);
      try {
        if (command === "undo" || command === "redo") {
          if (arg) throw new Error(`Usage: /${command}`);
          const { undo, session, isProcessing } = await client.getState();
          if (!mountedRef.current) return;
          if (isProcessing)
            throw new Error("Wait for the current turn to finish.");
          if (!undo) throw new Error("This server doesn't support undo.");
          if (command === "undo") {
            const choice = undo.choices.at(-1);
            if (!choice) throw new Error(undo.message ?? "Nothing to undo.");
            setRestore({ ...choice, history: session.history });
          } else {
            if (!undo.redoId)
              throw new Error(undo.redoMessage ?? "Nothing to redo.");
            const result = await client.redo(undo.redoId);
            if (mountedRef.current) onShowStatusMessage(result.message);
          }
          return;
        }
        const result = await client.command(command, arg);
        if (!mountedRef.current) return;
        if ("choices" in result) setCommandScreen({ command, menu: result });
        else if ("report" in result) setCommandScreen(result);
        else if ("jobs" in result) onShowJobs();
        else onShowStatusMessage(result.message);
      } catch (error) {
        if (mountedRef.current) onShowStatusMessage(formatError(error));
      } finally {
        await pollNow();
      }
    },
    [client, onShowJobs, onShowStatusMessage, pollNow],
  );

  const startRestore = (fromIndex: number) => {
    const choice = snapshot?.undo?.choices.find(
      (item) => item.fromIndex === fromIndex,
    );
    if (!choice || !snapshot) {
      onShowStatusMessage(snapshot?.undo?.message ?? "Nothing to undo.");
      return;
    }
    setRestore({ ...choice, history: snapshot.session.history });
  };

  const confirmRestore = async (preview: UndoPreview, mode: RestoreMode) => {
    setRestore(null);
    try {
      const result = await client.undo(preview.id, mode);
      if (mountedRef.current) onShowStatusMessage(result.message);
    } catch (error) {
      if (mountedRef.current) onShowStatusMessage(formatError(error));
    } finally {
      await pollNow();
    }
  };

  const handleUserMessage = useCallback(
    async (rawMessage: string, imageMap?: Map<string, Buffer>) => {
      const trimmed = rawMessage.trim();
      if (!trimmed) return;

      if (trimmed === "/jobs") {
        onShowJobs();
        return;
      }

      if (trimmed === "/diff") {
        try {
          const { diff } = await client.getDiff();
          if (mountedRef.current) {
            onShowDiff(diff);
          }
        } catch (error) {
          if (mountedRef.current) {
            onShowStatusMessage(formatError(error));
          }
        }
        return;
      }

      if (trimmed === "/exit") {
        exitingRef.current = true;
        pollAbortRef.current?.abort();
        try {
          await client.exitServer();
        } catch (error) {
          // fetch fails with a TypeError when the server is already gone. After
          // any other error, such as a refusal from a proxy, it may still run.
          if (!(error instanceof TypeError)) {
            exitingRef.current = false;
            if (mountedRef.current) {
              onShowStatusMessage(
                `cn serve may still be running: ${formatError(error)}. Press Ctrl+D to leave it.`,
              );
            }
            return;
          }
        }
        onExit();
        return;
      }

      const command = /^\/(\S+)/.exec(trimmed)?.[1];
      if (command && Object.hasOwn(attachCommands, command)) {
        await handleCommand(
          command,
          trimmed.slice(command.length + 1).trim() || undefined,
        );
        return;
      }
      try {
        const images = imageMap
          ? [...imageMap.entries()].map(([placeholder, data]) => ({
              placeholder,
              data: data.toString("base64"),
            }))
          : undefined;
        await client.sendMessage(
          trimmed,
          images,
          undefined,
          trimmed.startsWith("!") && !!trimmed.slice(1).trim(),
        );
        await pollNow();
      } catch (error) {
        if (mountedRef.current) {
          onShowStatusMessage(`Failed to send message: ${formatError(error)}`);
        }
      }
    },
    [
      client,
      handleCommand,
      onExit,
      onShowDiff,
      onShowJobs,
      onShowStatusMessage,
      pollNow,
    ],
  );

  useEffect(() => {
    // Advertise question support before the first turn builds its tool list.
    if (!polled || !initialPrompt || initialPromptSentRef.current) return;
    initialPromptSentRef.current = true;
    void handleUserMessage(initialPrompt);
  }, [polled, initialPrompt, handleUserMessage]);

  const handleToolPermissionResponse = useCallback(
    async (
      requestId: string,
      approved: boolean,
      createPolicy?: boolean,
      stopStream?: boolean,
    ) => {
      setAnsweredIds((prev) => new Set(prev).add(requestId));
      try {
        const result = await client.answerPermission({
          requestId,
          approved,
          remember: createPolicy,
          stopStream,
        });
        if (
          mountedRef.current &&
          approved &&
          createPolicy &&
          result.remembered === false
        ) {
          onShowStatusMessage(
            "Approved once (could not save rule to permissions.yaml)",
          );
        }
      } catch (error) {
        if (!mountedRef.current) return;
        if (error instanceof ServeHttpError && error.status === 400) {
          onShowStatusMessage(error.message);
        } else {
          // Allow retrying after a transient transport error
          setAnsweredIds((prev) => {
            const next = new Set(prev);
            next.delete(requestId);
            return next;
          });
          onShowStatusMessage(
            `Failed to send permission decision: ${formatError(error)}`,
          );
        }
      } finally {
        await pollNow();
      }
    },
    [client, onShowStatusMessage, pollNow],
  );

  const handleEditMessage = useCallback(
    async (fromIndex: number, message: string) => {
      const trimmed = message.trim();
      if (!trimmed) return false;
      if (trimmed === "/jobs") {
        onShowJobs();
        return "keep";
      }
      if (trimmed === "/diff") {
        try {
          const { diff } = await client.getDiff();
          if (mountedRef.current) onShowDiff(diff);
          return "keep";
        } catch (error) {
          if (mountedRef.current) onShowStatusMessage(formatError(error));
          return false;
        }
      }
      if (trimmed === "/exit") {
        await handleUserMessage(trimmed);
        return "keep";
      }
      const command = /^\/(\S+)/.exec(trimmed)?.[1];
      if (command && Object.hasOwn(attachCommands, command)) {
        await handleCommand(
          command,
          trimmed.slice(command.length + 1).trim() || undefined,
        );
        return "close";
      }
      try {
        await client.editMessage(
          fromIndex,
          trimmed,
          undefined,
          trimmed.startsWith("!") && !!trimmed.slice(1).trim(),
        );
        await pollNow();
        return "close";
      } catch (error) {
        if (mountedRef.current) {
          onShowStatusMessage(`Failed to edit message: ${formatError(error)}`);
        }
        return false;
      }
    },
    [
      client,
      handleCommand,
      handleUserMessage,
      onShowDiff,
      onShowJobs,
      onShowStatusMessage,
      pollNow,
    ],
  );

  const handleInterrupt = useCallback(async () => {
    try {
      const result = await client.pause();
      if (mountedRef.current && result.success) {
        onShowStatusMessage(result.message || "Agent run paused");
      }
    } catch (error) {
      if (mountedRef.current) {
        onShowStatusMessage(`Failed to pause: ${formatError(error)}`);
      }
    } finally {
      await pollNow();
    }
  }, [client, onShowStatusMessage, pollNow]);

  const handleStopSubagent = useCallback(
    async (id: string) => {
      try {
        await client.stopSubagent(id);
      } catch (error) {
        if (mountedRef.current) {
          onShowStatusMessage(formatError(error));
        }
      } finally {
        await pollNow();
      }
    },
    [client, onShowStatusMessage, pollNow],
  );

  const handleStopAllSubagents = useCallback(async () => {
    const running = (snapshot?.subagents ?? []).filter(
      (s) => s.state === BackgroundSubagentState.Running,
    );
    const results = await Promise.allSettled(
      running.map((s) => client.stopSubagent(s.id)),
    );
    // 404: it finished before the request arrived
    const failure = results.find(
      (result) =>
        result.status === "rejected" &&
        !(
          result.reason instanceof ServeHttpError &&
          result.reason.status === 404
        ),
    );
    if (failure?.status === "rejected" && mountedRef.current) {
      onShowStatusMessage(
        `Failed to stop a subagent: ${formatError(failure.reason)}`,
      );
    }
    await pollNow();
  }, [client, onShowStatusMessage, pollNow, snapshot?.subagents]);

  return {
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
    handleEditMessage,
    commandScreen,
    restore,
    previewUndo: client.previewUndo,
    startRestore,
    confirmRestore,
    cancelRestore: () => setRestore(null),
    closeCommand: () => setCommandScreen(null),
    handleCommand,
    handleQuestion,
    questionAttempt,
    handleToolPermissionResponse,
    handleInterrupt,
    handleStopSubagent,
    handleStopAllSubagents,
  };
}
