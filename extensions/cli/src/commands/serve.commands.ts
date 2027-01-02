import { isValidSessionId } from "@nextcli/context";

import { attachCommands, type CommandResult } from "../attach/commands.js";
import { stopPreparations } from "../checkpoint/state.js";
import { compactChatHistory, compactionDoneMessage } from "../compaction.js";
import { clearLastResponseUsage } from "../context/lastUsage.js";
import { interactiveContextReport } from "../context/report.js";
import { historyManager } from "../historyManager.js";
import { serveInfoReport } from "../infoScreen.js";
import { services } from "../services/index.js";
import {
  findWorkspaceSession,
  resumeWorkspaceSession,
  startNewSession,
  updateSessionTitle,
} from "../session.js";
import { stillRunningMessage } from "../stream/backgroundReports.js";
import { messageQueue } from "../stream/messageQueue.js";
import { dropSubagents } from "../subagent/background.js";
import { subagentsSaved } from "../subagent/unsaved.js";

import { handleInit } from "./init.js";
import type { ServerState } from "./serve.helpers.js";
import { runSetting } from "./serve.settings.js";

function workspaceSessions() {
  return historyManager
    .list({ workspaceDirectory: process.cwd(), limit: 100 })
    .filter(
      (s) =>
        s.workspaceDirectory === process.cwd() && isValidSessionId(s.sessionId),
    );
}

async function switchSession(state: ServerState, id?: string) {
  // Throws for a chat that can't be resumed, before any work is stopped
  if (id) findWorkspaceSession(id);
  // Stopped work still charges the old session. clearLastResponseUsage also
  // drops its prepared checkpoint summary and resets the token anchor.
  dropSubagents();
  clearLastResponseUsage();
  await Promise.all([stopPreparations(), subagentsSaved()]);
  state.session = id ? resumeWorkspaceSession(id) : startNewSession();
  services.snapshot.clearRedo();
  await services.chatHistory.initialize(state.session, false);
  return {
    message: id ? `Resumed ${state.session.title}` : "Chat history cleared",
  };
}

async function compact(state: ServerState) {
  const controller = new AbortController();
  state.currentAbortController = controller;
  state.isCompacting = true;
  try {
    const result = await compactChatHistory(
      services.chatHistory.getHistory(),
      state.model,
      state.llmApi,
      { abortController: controller },
    );
    controller.signal.throwIfAborted();
    const history = [...result.compactedHistory];
    const running = stillRunningMessage();
    if (running)
      history.push({
        message: { role: "user", content: running },
        contextItems: [],
      });
    services.chatHistory.compact(history, result.compactionIndex);
    // Redo appends the undone turns onto whatever history is current.
    services.snapshot.clearRedo();
    return { message: compactionDoneMessage(result) };
  } catch (error) {
    if (controller.signal.aborted) return { message: "Compaction cancelled." };
    throw error;
  } finally {
    state.currentAbortController = null;
    state.isCompacting = false;
  }
}

/** An explicit allowlist, not the local dispatcher (which also imports files,
 * runs skills and can launch client-only actions). Only /init queues a prompt. */
export async function runServeCommand(
  state: ServerState,
  body: { command?: unknown; arg?: unknown } | undefined,
): Promise<CommandResult> {
  const { command, arg = "" } = body ?? {};
  if (typeof command !== "string" || typeof arg !== "string") {
    throw new Error("Expected a command name and optional string argument.");
  }
  switch (command) {
    case "help":
      return {
        report: [
          "Shift+Tab: cycle modes · Esc: interrupt or close · Ctrl+D: detach",
          ...Object.entries(attachCommands).map(
            ([name, description]) => `/${name}  ${description}`,
          ),
        ].join("\n"),
      };
    case "info":
      return { report: serveInfoReport() };
    case "context":
      return { report: await interactiveContextReport() };
    case "title":
    case "rename": {
      const title = arg.trim();
      if (!title) throw new Error(`Usage: /${command} <title>`);
      updateSessionTitle(title);
      return { message: `Session title updated to: "${title}"` };
    }
    case "fork":
      // Like local /fork, but leave the server's clipboard alone.
      return {
        report: `Run on the serve host: cn --fork ${state.session.sessionId}`,
      };
    case "clear":
      return switchSession(state);
    case "resume": {
      if (!arg) {
        const sessions = workspaceSessions();
        return {
          title: "Resume session",
          choices: sessions.map(({ sessionId, title }) => ({
            label: title,
            value: sessionId,
            description: sessionId,
            selected: sessionId === state.session.sessionId,
          })),
        };
      }
      return switchSession(state, arg);
    }
    case "init": {
      const { newInput } = await handleInit([], state.config);
      if (!newInput) throw new Error("Could not prepare /init.");
      await messageQueue.enqueueMessage(newInput);
      return { message: "Queued /init" };
    }
    case "compact":
      return compact(state);
    case "model":
    case "config":
    case "mcp":
    case "mode":
    case "plan":
    case "auto":
    case "normal": {
      const result = await runSetting(command, arg);
      const { model, llmApi } = services.model.getState();
      if (model && llmApi) {
        state.model = model;
        state.llmApi = llmApi;
        state.config = services.config.getState().config;
      }
      return result;
    }
    default:
      throw new Error("Unknown session command. Try /help.");
  }
}
