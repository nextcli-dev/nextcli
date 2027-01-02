import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ServeHttpError, type ServeClient } from "../../attach/serveClient.js";
import type { ServeSnapshot } from "../../session.js";
import { BackgroundSubagentState } from "../../subagent/background.js";
import { formatError } from "../../util/formatError.js";
import { requestToShow } from "../hooks/permissionQueue.js";
import type { ActivePermissionRequest } from "../hooks/useChat.types.js";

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

  const mountedRef = useRef(true);
  const exitingRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const pendingPollRef = useRef(false);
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
    try {
      const next = await client.getState();
      if (!mountedRef.current || exitingRef.current) return;
      applySnapshot(next);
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
    };
  }, [pollIntervalMs, pollNow]);

  useEffect(() => {
    if (!initialPrompt || initialPromptSentRef.current) return;
    const trimmed = initialPrompt.trim();
    if (!trimmed) return;
    initialPromptSentRef.current = true;
    void client
      .sendMessage(trimmed)
      .then(() => pollNow())
      .catch((error) => {
        if (!mountedRef.current) return;
        onShowStatusMessage(
          `Failed to send initial prompt: ${formatError(error)}`,
        );
      });
  }, [client, initialPrompt, onShowStatusMessage, pollNow]);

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
    { typing: isTyping, questionShown: false },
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

  const handleUserMessage = useCallback(
    async (rawMessage: string) => {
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
        try {
          await client.exitServer();
        } catch {
          // Server may close the socket while shutting down
        }
        onExit();
        return;
      }

      try {
        await client.sendMessage(trimmed);
        await pollNow();
      } catch (error) {
        if (mountedRef.current) {
          onShowStatusMessage(`Failed to send message: ${formatError(error)}`);
        }
      }
    },
    [client, onExit, onShowDiff, onShowJobs, onShowStatusMessage, pollNow],
  );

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
          remember: approved ? !!createPolicy : false,
          stopStream: approved ? false : !!stopStream,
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
    await Promise.allSettled(running.map((s) => client.stopSubagent(s.id)));
    await pollNow();
  }, [client, pollNow, snapshot?.subagents]);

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
    handleToolPermissionResponse,
    handleInterrupt,
    handleStopSubagent,
    handleStopAllSubagents,
  };
}
