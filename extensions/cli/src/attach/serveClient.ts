import type { AnswerSet } from "@nextcli/ask-question";

import type { UndoPreview } from "../commands/serve.undo.js";
import type { ServeSnapshot } from "../session.js";
import type { RestoreMode } from "../undo/turnSnapshot.js";

import type { CommandResult } from "./commands.js";

export const DEFAULT_SERVE_URL = "http://127.0.0.1:8000";

/** How long the requests cn serve answers at once may take */
const REQUEST_TIMEOUT_MS = 10_000;

export class ServeHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ServeHttpError";
    this.status = status;
  }
}

export interface PermissionDecision {
  requestId: string;
  approved: boolean;
  remember?: boolean;
  stopStream?: boolean;
}

export interface PermissionResponse {
  success: boolean;
  approved: boolean;
  remembered?: boolean;
}

export interface MessageResponse {
  queued: boolean;
  position: number;
}

export interface PauseResponse {
  success: boolean;
  message: string;
}

export interface StopSubagentResponse {
  success: boolean;
}

export interface DiffResponse {
  diff: string;
}

export interface ExitResponse {
  success: boolean;
  message: string;
}

export interface ServeClient {
  readonly baseUrl: string;
  getState(
    signal?: AbortSignal,
    acceptsQuestions?: boolean,
  ): Promise<ServeSnapshot>;
  command(command: string, arg?: string): Promise<CommandResult>;
  answerQuestion(
    requestId: string,
    answers: AnswerSet,
  ): Promise<{ success: boolean }>;
  previewUndo(id: string): Promise<UndoPreview>;
  undo(id: string, mode: RestoreMode): Promise<{ message: string }>;
  redo(id: string): Promise<{ message: string }>;
  sendMessage(
    message: string,
    images?: { placeholder: string; data: string }[],
    signal?: AbortSignal,
    shell?: boolean,
  ): Promise<MessageResponse>;
  searchFiles(
    query: string,
    signal?: AbortSignal,
  ): Promise<{
    files: Array<{ path: string; displayName: string; positions?: number[] }>;
    error?: string | null;
  }>;
  refreshFiles(signal?: AbortSignal): Promise<{ success: boolean }>;
  editMessage(
    fromIndex: number,
    message: string,
    signal?: AbortSignal,
    shell?: boolean,
  ): Promise<MessageResponse>;
  answerPermission(
    decision: PermissionDecision,
    signal?: AbortSignal,
  ): Promise<PermissionResponse>;
  pause(signal?: AbortSignal): Promise<PauseResponse>;
  stopSubagent(id: string, signal?: AbortSignal): Promise<StopSubagentResponse>;
  getDiff(signal?: AbortSignal): Promise<DiffResponse>;
  exitServer(signal?: AbortSignal): Promise<ExitResponse>;
}

/**
 * Validates and normalizes a cn serve base URL (http or https, no trailing
 * slash, no credentials, query or fragment). Preserves any base path so
 * reverse-proxied serve URLs work.
 */
export function normalizeServeUrl(raw?: string): string {
  const input = raw?.trim() || DEFAULT_SERVE_URL;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(
      `Invalid serve URL "${input}". Expected an http:// or https:// URL.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}". Expected http:// or https://.`,
    );
  }
  // The URL isn't repeated in this error, so the password isn't printed
  if (parsed.username || parsed.password) {
    throw new Error(
      "Invalid serve URL. URL must not include a username or password.",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      `Invalid serve URL "${input}". URL must not include a query string or fragment.`,
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let parsed: unknown;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!response.ok) {
        throw new ServeHttpError(
          response.status,
          text || `HTTP ${response.status} ${response.statusText}`,
        );
      }
      throw new Error(
        `Invalid JSON response from server: ${text.slice(0, 80)}`,
      );
    }
  }
  if (!response.ok) {
    const errorMessage =
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof (parsed as { error: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `HTTP ${response.status} ${response.statusText}`;
    throw new ServeHttpError(response.status, errorMessage);
  }
  if (parsed === undefined) {
    throw new Error("Empty response from server");
  }
  return parsed as T;
}

/** Whether a /state response has what the attach screen reads from it */
function isServeSnapshot(value: unknown): value is ServeSnapshot {
  const state = value as Partial<ServeSnapshot> | null;
  return (
    Array.isArray(state?.session?.history) &&
    Array.isArray(state.pendingPermissions) &&
    Array.isArray(state.subagents)
  );
}

export function createServeClient(
  url?: string,
  { timeoutMs = REQUEST_TIMEOUT_MS }: { timeoutMs?: number } = {},
): ServeClient {
  const baseUrl = normalizeServeUrl(url);

  const withTimeout = (signal?: AbortSignal, ms = timeoutMs) => {
    const timeout = AbortSignal.timeout(ms);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };

  const get = async <T>(
    path: string,
    signal?: AbortSignal,
    headers?: HeadersInit,
  ): Promise<T> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "GET",
      headers,
      signal,
    });
    return parseJsonResponse<T>(response);
  };

  const post = async <T>(
    path: string,
    body?: object,
    signal?: AbortSignal,
  ): Promise<T> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal,
    });
    return parseJsonResponse<T>(response);
  };

  return {
    baseUrl,
    getState: async (signal, acceptsQuestions = false) => {
      const state = await get<unknown>(
        "/state",
        withTimeout(signal),
        acceptsQuestions ? { "X-NextCLI-Questions": "1" } : undefined,
      );
      if (!isServeSnapshot(state)) {
        throw new Error(
          "The response is not a cn serve session. Check the URL, and that the server runs a cn version with cn attach.",
        );
      }
      return state;
    },
    command: (command, arg) =>
      post<CommandResult>("/command", { command, arg }),
    previewUndo: (id) => post<UndoPreview>("/undo/preview", { id }),
    undo: (id, mode) => post<{ message: string }>("/undo", { id, mode }),
    redo: (id) => post<{ message: string }>("/redo", { id }),
    answerQuestion: (requestId, answers) =>
      post<{ success: boolean }>(
        "/question",
        { requestId, answers },
        withTimeout(),
      ),
    sendMessage: (message, images, signal, shell) =>
      post<MessageResponse>(
        "/message",
        {
          message,
          ...(images?.length ? { images } : {}),
          ...(shell ? { shell: true } : {}),
        },
        images?.length ? withTimeout(signal, 60_000) : signal,
      ),
    searchFiles: (query, signal) =>
      get<{
        files: Array<{
          path: string;
          displayName: string;
          positions?: number[];
        }>;
        error?: string | null;
      }>(`/files?q=${encodeURIComponent(query)}`, withTimeout(signal)),
    refreshFiles: (signal) =>
      post<{ success: boolean }>("/files/refresh", undefined, signal),
    editMessage: (fromIndex, message, signal, shell) =>
      post<MessageResponse>(
        "/edit",
        { fromIndex, message, ...(shell ? { shell: true } : {}) },
        signal,
      ),
    answerPermission: (decision, signal) => {
      const payload: PermissionDecision = {
        requestId: decision.requestId,
        approved: decision.approved,
        ...(decision.approved && decision.remember ? { remember: true } : {}),
        ...(!decision.approved && decision.stopStream
          ? { stopStream: true }
          : {}),
      };
      return post<PermissionResponse>("/permission", payload, signal);
    },
    pause: (signal) => post<PauseResponse>("/pause", undefined, signal),
    stopSubagent: (id, signal) =>
      post<StopSubagentResponse>(
        `/subagents/${encodeURIComponent(id)}/stop`,
        undefined,
        signal,
      ),
    getDiff: (signal) => get<DiffResponse>("/diff", signal),
    exitServer: (signal) =>
      post<ExitResponse>("/exit", undefined, withTimeout(signal)),
  };
}
