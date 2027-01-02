import fs from "node:fs/promises";
import path from "node:path";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import type { Express, Request, Response } from "express";

import { attachCommands } from "../attach/commands.js";
import { checkToolPermission } from "../permissions/permissionChecker.js";
import { services } from "../services/index.js";
import { isPersonsMessage } from "../stream/hostMessages.js";
import { messageQueue } from "../stream/messageQueue.js";
import {
  dropSubagentsOf,
  formatMessageWithFiles,
} from "../ui/hooks/useChat.helpers.js";
import { handleBashModeProcessing } from "../ui/hooks/useChat.shellMode.js";
import {
  MAX_IMAGE_COUNT,
  MAX_IMAGE_SIZE,
  MAX_TOTAL_IMAGE_MEMORY,
} from "../ui/TextBuffer.js";
import { formatError } from "../util/formatError.js";

import type { ServerState } from "./serve.helpers.js";

export interface ServeImage {
  placeholder: string;
  data: string;
}

export interface ServeMessage {
  message: string;
  imageMap?: Map<string, Buffer>;
  shell?: boolean;
}

const QUOTED_MENTION = /(^|[\s])@(?:"([^"]+)"|'([^']+)')/g;
const UNQUOTED_MENTION = /(^|[\s])@([^\s]+)/g;
const TRAILING_PUNCTUATION = /[.,;:!?()[\]}]+$/;

function insideWorkspace(cwd: string, resolved: string): boolean {
  const relative = path.relative(cwd, resolved);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

async function readMention(
  mention: string,
  cwd: string,
  seen: Set<string>,
): Promise<{ path: string; content: string } | undefined> {
  if (!mention || mention.includes("\0") || path.isAbsolute(mention)) {
    return undefined;
  }
  const resolved = path.resolve(cwd, mention);
  if (!insideWorkspace(cwd, resolved) || seen.has(resolved)) return undefined;
  seen.add(resolved);
  try {
    const real = await fs.realpath(resolved);
    if (!insideWorkspace(cwd, real)) return undefined;
    const stat = await fs.stat(real);
    if (!stat.isFile()) return undefined;
    return { path: real, content: await fs.readFile(real, "utf-8") };
  } catch {
    return undefined;
  }
}

/** Read `@path` mentions from the serve workspace into context items. */
export async function attachedFilesFromMessage(
  message: string,
  cwd = process.cwd(),
): Promise<Array<{ path: string; content: string }>> {
  const files: Array<{ path: string; content: string }> = [];
  const seen = new Set<string>();
  const consumed = new Set<number>();

  for (const match of message.matchAll(QUOTED_MENTION)) {
    const mention = match[2] ?? match[3];
    const at = (match.index ?? 0) + match[1].length;
    consumed.add(at);
    const file = mention ? await readMention(mention, cwd, seen) : undefined;
    if (file) files.push(file);
  }

  for (const match of message.matchAll(UNQUOTED_MENTION)) {
    const at = (match.index ?? 0) + match[1].length;
    if (consumed.has(at)) continue;
    const raw = match[2];
    if (!raw || raw.startsWith('"') || raw.startsWith("'")) continue;
    let file = await readMention(raw, cwd, seen);
    if (!file) {
      const trimmed = raw.replace(TRAILING_PUNCTUATION, "");
      if (trimmed && trimmed !== raw) {
        file = await readMention(trimmed, cwd, seen);
      }
    }
    if (file) files.push(file);
  }
  return files;
}

export function imageMapFromBody(
  images: unknown,
): Map<string, Buffer> | undefined {
  if (images === undefined) return undefined;
  if (!Array.isArray(images)) throw new Error("images must be an array.");
  if (images.length > MAX_IMAGE_COUNT) {
    throw new Error(`At most ${MAX_IMAGE_COUNT} images can be sent.`);
  }
  const imageMap = new Map<string, Buffer>();
  let total = 0;
  for (const image of images) {
    if (
      !image ||
      typeof image !== "object" ||
      typeof (image as ServeImage).placeholder !== "string" ||
      typeof (image as ServeImage).data !== "string" ||
      !(image as ServeImage).placeholder ||
      !(image as ServeImage).data
    ) {
      throw new Error("Each image needs a placeholder and base64 data.");
    }
    const { placeholder, data } = image as ServeImage;
    const buffer = Buffer.from(data, "base64");
    if (buffer.length === 0) throw new Error("Image data is empty.");
    if (buffer.length > MAX_IMAGE_SIZE) {
      throw new Error("Each image must be at most 10MB.");
    }
    total += buffer.length;
    if (total > MAX_TOTAL_IMAGE_MEMORY) {
      throw new Error("Images must total at most 50MB.");
    }
    imageMap.set(placeholder, buffer);
  }
  return imageMap;
}

function parseShellFlag(shell: unknown, message: string): boolean {
  if (shell === undefined || shell === false) return false;
  if (shell !== true) throw new Error("shell must be true or omitted.");
  if (!isShellMessage(message)) {
    throw new Error("shell: true needs a ! command.");
  }
  return true;
}

export function parseServeMessage(body: unknown): ServeMessage {
  if (!body || typeof body !== "object") {
    throw new Error("Message field is required");
  }
  const { message, images, shell } = body as {
    message?: unknown;
    images?: unknown;
    shell?: unknown;
  };
  if (typeof message !== "string" || !message) {
    throw new Error("Message field is required");
  }
  return {
    message,
    imageMap: imageMapFromBody(images),
    shell: parseShellFlag(shell, message),
  };
}

export async function historyItemForMessage(
  message: string,
  imageMap?: Map<string, Buffer>,
): Promise<ChatHistoryItem> {
  return formatMessageWithFiles(
    message,
    await attachedFilesFromMessage(message),
    imageMap,
  );
}

export function isShellMessage(message: string): boolean {
  return (
    !!message.trimStart().startsWith("!") &&
    !!message.trimStart().slice(1).trim()
  );
}

/** Why a `shell: true` command cannot run, or undefined when it can. */
export function shellRefusal(
  state: ServerState,
  message: string,
  shell?: boolean,
): string | undefined {
  if (!shell) return undefined;
  if (!isShellMessage(message)) return "shell: true needs a ! command.";
  const permissions = services.toolPermissions.getPermissions();
  if (state.readonly || permissions.readonly) {
    return "Shell mode is off on a read-only server.";
  }
  // With the command, so `Bash(git push*)` applies too. Only an exclude rule
  // refuses: a person typed this, so a command that only the agent may not
  // run, such as sudo, runs as in the local TUI.
  const command = message.trimStart().slice(1).trim();
  const { permission, matchedPolicy } = checkToolPermission(
    { name: "Bash", arguments: { command } },
    permissions,
  );
  if (permission === "exclude" && matchedPolicy?.permission === "exclude") {
    return "An exclude rule for Bash refuses this command.";
  }
  return undefined;
}

export async function runServeShell(
  message: string,
  state: ServerState,
): Promise<void> {
  const refusal = shellRefusal(state, message, true);
  if (refusal) throw new Error(refusal);
  const controller = state.currentAbortController ?? new AbortController();
  state.currentAbortController = controller;
  try {
    await handleBashModeProcessing(message, {
      wait: true,
      signal: controller.signal,
    });
  } finally {
    if (state.currentAbortController === controller) {
      state.currentAbortController = null;
    }
  }
}

/** Map a displayed history index (no system messages) to the live history. */
export function historyIndexFromDisplay(
  history: readonly ChatHistoryItem[],
  fromIndex: number,
): number | undefined {
  if (!Number.isInteger(fromIndex) || fromIndex < 0) return undefined;
  let visible = 0;
  for (let index = 0; index < history.length; index++) {
    if (history[index].message.role === "system") continue;
    if (visible === fromIndex) return index;
    visible++;
  }
  return undefined;
}

export async function editServeMessage(
  body: unknown,
  state: ServerState,
): Promise<{ queued: true; position: number }> {
  if (
    !body ||
    typeof body !== "object" ||
    typeof (body as { fromIndex?: unknown }).fromIndex !== "number" ||
    typeof (body as { message?: unknown }).message !== "string" ||
    !(body as { message: string }).message.trim()
  ) {
    throw new Error("Expected fromIndex and a message.");
  }
  const { fromIndex, message, shell } = body as {
    fromIndex: number;
    message: string;
    shell?: unknown;
  };
  const trimmed = message.trim();
  const slash = /^\/(\S+)/.exec(trimmed)?.[1];
  if (slash && Object.hasOwn(attachCommands, slash)) {
    throw new Error("Slash commands cannot replace an edited message.");
  }
  const wantsShell = parseShellFlag(shell, trimmed);
  const refusal = shellRefusal(state, trimmed, wantsShell);
  if (refusal) throw new Error(refusal);

  const history = services.chatHistory.getHistory();
  const index = historyIndexFromDisplay(history, fromIndex);
  if (index === undefined || !isPersonsMessage(history[index])) {
    throw new Error("That message cannot be edited.");
  }
  const rewinded = history.slice(0, index);
  dropSubagentsOf(history.slice(index));
  messageQueue.clear();
  services.chatHistory.setHistory(rewinded);
  await messageQueue.enqueueMessage(trimmed, undefined, undefined, wantsShell);
  return { queued: true, position: messageQueue.getQueueLength() };
}

export async function listServeFiles(query: unknown): Promise<{
  files: Array<{ path: string; displayName: string; positions?: number[] }>;
  error?: string | null;
}> {
  const filter = typeof query === "string" ? query : "";
  const error = services.fileIndex.getError();
  let files;
  try {
    files = await services.fileIndex.filterFiles(filter, 10);
  } catch (caught) {
    const text = caught instanceof Error ? caught.message : String(caught);
    if (!text.includes("search cancelled")) throw caught;
    files = await services.fileIndex.filterFiles(filter, 10);
  }
  return {
    files: files.map((file) => ({
      path: file.path,
      displayName: file.displayName,
      ...(file.positions ? { positions: [...file.positions] } : {}),
    })),
    ...(error ? { error } : {}),
  };
}

export function registerServeInputRoutes(
  app: Express,
  state: ServerState,
  turns: {
    busy: boolean;
    command: <T>(work: () => Promise<T>) => Promise<T>;
    run: () => Promise<void>;
  },
): void {
  app.get("/files", async (req: Request, res: Response) => {
    state.lastActivity = Date.now();
    try {
      res.json(await listServeFiles(req.query.q));
    } catch (error) {
      res.status(500).json({ error: formatError(error) });
    }
  });

  app.post("/files/refresh", async (_req: Request, res: Response) => {
    state.lastActivity = Date.now();
    try {
      await services.fileIndex.refreshIndex(true);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: formatError(error) });
    }
  });

  app.post("/edit", async (req: Request, res: Response) => {
    state.lastActivity = Date.now();
    if (turns.busy || !state.serverRunning) {
      return res
        .status(409)
        .json({ error: "Wait for the current turn to finish." });
    }
    try {
      res.json(await turns.command(() => editServeMessage(req.body, state)));
    } catch (error) {
      res.status(400).json({ error: formatError(error) });
    }
  });

  app.post("/message", async (req: Request, res: Response) => {
    state.lastActivity = Date.now();
    let parsed;
    try {
      parsed = parseServeMessage(req.body);
    } catch (error) {
      return res.status(400).json({ error: formatError(error) });
    }
    const refusal = shellRefusal(state, parsed.message, parsed.shell);
    if (refusal) {
      return res.status(400).json({ error: refusal });
    }
    await messageQueue.enqueueMessage(
      parsed.message,
      parsed.imageMap,
      undefined,
      parsed.shell,
    );
    res.json({ queued: true, position: messageQueue.getQueueLength() });
    if (!state.isProcessing) void turns.run();
  });
}
