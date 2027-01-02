import type { ServeSnapshot } from "../session.js";

export const DEFAULT_SERVE_URL = "http://127.0.0.1:8000";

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
  getState(signal?: AbortSignal): Promise<ServeSnapshot>;
  sendMessage(message: string, signal?: AbortSignal): Promise<MessageResponse>;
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
 * slash, no query or fragment). Preserves any base path so reverse-proxied
 * serve URLs work.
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
  return parsed as T;
}

export function createServeClient(
  url?: string,
  fetchImpl: typeof fetch = fetch,
): ServeClient {
  const baseUrl = normalizeServeUrl(url);

  const get = async <T>(path: string, signal?: AbortSignal): Promise<T> => {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: "GET",
      signal,
    });
    return parseJsonResponse<T>(response);
  };

  const post = async <T>(
    path: string,
    body?: object,
    signal?: AbortSignal,
  ): Promise<T> => {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal,
    });
    return parseJsonResponse<T>(response);
  };

  return {
    baseUrl,
    getState: (signal) => get<ServeSnapshot>("/state", signal),
    sendMessage: (message, signal) =>
      post<MessageResponse>("/message", { message }, signal),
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
    exitServer: (signal) => post<ExitResponse>("/exit", undefined, signal),
  };
}
