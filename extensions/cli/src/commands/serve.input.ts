import fs from "node:fs/promises";
import path from "node:path";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import type { Express, Request, Response } from "express";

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
  images?: ServeImage[];
}

const MENTION = /(^|[\s])@([^\s]+)/g;

function insideWorkspace(cwd: string, resolved: string): boolean {
  const relative = path.relative(cwd, resolved);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

/** Read `@path` mentions from the serve workspace into context items. */
export async function attachedFilesFromMessage(
  message: string,
  cwd = process.cwd(),
): Promise<Array<{ path: string; content: string }>> {
  const files: Array<{ path: string; content: string }> = [];
  const seen = new Set<string>();
  for (const match of message.matchAll(MENTION)) {
    const mention = match[2];
    if (!mention || mention.includes("\0") || path.isAbsolute(mention))
      continue;
    const resolved = path.resolve(cwd, mention);
    if (!insideWorkspace(cwd, resolved) || seen.has(resolved)) continue;
    seen.add(resolved);
    try {
      const real = await fs.realpath(resolved);
      if (!insideWorkspace(cwd, real)) continue;
      const stat = await fs.stat(real);
      if (!stat.isFile()) continue;
      files.push({ path: real, content: await fs.readFile(real, "utf-8") });
    } catch {
      // A mention that is not a readable file stays as text.
    }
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

export function parseServeMessage(body: unknown): ServeMessage {
  if (!body || typeof body !== "object") {
    throw new Error("Message field is required");
  }
  const { message, images } = body as { message?: unknown; images?: unknown };
  if (typeof message !== "string" || !message) {
    throw new Error("Message field is required");
  }
  if (images !== undefined) imageMapFromBody(images);
  return { message, images: images as ServeImage[] | undefined };
}

export async function historyItemForMessage(
  message: string,
  images?: ServeImage[],
): Promise<ChatHistoryItem> {
  return formatMessageWithFiles(
    message,
    await attachedFilesFromMessage(message),
    imageMapFromBody(images),
  );
}

export function isShellMessage(message: string): boolean {
  return (
    !!message.trimStart().startsWith("!") &&
    !!message.trimStart().slice(1).trim()
  );
}

export async function runServeShell(
  message: string,
  state: ServerState,
): Promise<void> {
  if (state.readonly) {
    throw new Error("Shell mode is off on a read-only server.");
  }
  const controller = new AbortController();
  state.currentAbortController = controller;
  try {
    await handleBashModeProcessing(message, {
      wait: true,
      signal: controller.signal,
    });
  } finally {
    state.currentAbortController = null;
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
  const { fromIndex, message } = body as { fromIndex: number; message: string };
  const history = services.chatHistory.getHistory();
  const index = historyIndexFromDisplay(history, fromIndex);
  if (index === undefined || !isPersonsMessage(history[index])) {
    throw new Error("That message cannot be edited.");
  }
  const rewinded = history.slice(0, index);
  dropSubagentsOf(history.slice(index));
  messageQueue.clear();
  services.chatHistory.setHistory(rewinded);
  await messageQueue.enqueueMessage(message.trim());
  return { queued: true, position: messageQueue.getQueueLength() };
}

export async function listServeFiles(query: unknown): Promise<{
  files: Array<{ path: string; displayName: string; positions?: number[] }>;
}> {
  const filter = typeof query === "string" ? query : "";
  const files = await services.fileIndex.filterFiles(filter, 10);
  return {
    files: files.map((file) => ({
      path: file.path,
      displayName: file.displayName,
      ...(file.positions ? { positions: [...file.positions] } : {}),
    })),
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
      const query = req.query.q;
      res.json(await listServeFiles(typeof query === "string" ? query : ""));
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
      res.json(await turns.command(() => editServeMessage(req.body)));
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
    if (state.readonly && isShellMessage(parsed.message)) {
      return res
        .status(400)
        .json({ error: "Shell mode is off on a read-only server." });
    }
    await messageQueue.enqueueMessage(
      parsed.message,
      undefined,
      undefined,
      parsed.images,
    );
    res.json({ queued: true, position: messageQueue.getQueueLength() });
    if (!state.isProcessing) void turns.run();
  });
}
