import { type AddressInfo, isIPv6 } from "node:net";

import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { isValidSessionId, SESSION_ID_RULE } from "@nextcli/context";
import chalk from "chalk";
import express, { Request, Response } from "express";

import { ToolPermissionServiceState } from "src/services/ToolPermissionService.js";
import { prependPrompt } from "src/util/promptProcessor.js";

import { keepPreparationsAcrossTurns } from "../checkpoint/preparation.js";
import { stopPreparations } from "../checkpoint/state.js";
import { processCommandFlags } from "../flags/flagProcessor.js";
import { setAgentId } from "../index.js";
import { toolPermissionManager } from "../permissions/permissionManager.js";
import {
  getService,
  initializeServices,
  SERVICE_NAMES,
  services,
} from "../services/index.js";
import {
  AgentFileServiceState,
  ConfigServiceState,
  ModelServiceState,
} from "../services/types.js";
import {
  createSession,
  getCompleteStateSnapshot,
  getSessionUsage,
  loadOrCreateSessionById,
  type ServeSnapshot,
} from "../session.js";
import { configureAgentLoopLimits } from "../stream/agentLoopLimits.js";
import { messageQueue } from "../stream/messageQueue.js";
import {
  backgroundSubagents,
  dropSubagents,
  keepSubagentsAcrossRuns,
  runningSubagents,
  stopSubagentsForUser,
} from "../subagent/background.js";
import { configureMaxSubagents } from "../subagent/slots.js";
import { subagentsSaved } from "../subagent/unsaved.js";
import { constructSystemMessage } from "../systemMessage.js";
import { telemetryService } from "../telemetry/telemetryService.js";
import { gracefulExit, updateAgentMetadata } from "../util/exit.js";
import { formatError } from "../util/formatError.js";
import { getGitDiffSnapshot } from "../util/git.js";
import { logger } from "../util/logger.js";
import { setSessionEffort } from "../util/modelSettings.js";
import { readStdinSync } from "../util/stdin.js";

import { ExtendedCommandOptions } from "./BaseCommandOptions.js";
import { runServeCommand } from "./serve.commands.js";
import { serveContext } from "./serve.context.js";
import { type ServerState } from "./serve.helpers.js";
import { registerServeInputRoutes } from "./serve.input.js";
import { permissionHandler } from "./serve.permission.js";
import { ServeQuestions } from "./serve.questions.js";
import { configureServeSettings } from "./serve.settings.js";
import { serverTurns } from "./serve.turns.js";
import { getUndoState, previewUndo, redo, undo } from "./serve.undo.js";

interface ServeOptions extends ExtendedCommandOptions {
  timeout?: string;
  port?: string;
  /** The address to listen on */
  host?: string;
  /** Storage identifier for remote sync */
  id?: string;
}

/**
 * Decide whether to enqueue the initial prompt on server startup.
 * We only want to send it when starting a brand-new session; if any non-system
 * messages already exist (e.g., after resume), skip to avoid replaying.
 */
export function shouldQueueInitialPrompt(
  history: ChatHistoryItem[],
  prompt?: string | null,
): boolean {
  if (!prompt) {
    return false;
  }

  // If there are any non-system messages, we already have conversation context
  const hasConversation = history.some(
    (item) => item.message.role !== "system",
  );
  return !hasConversation;
}

/** Whether only this machine can connect to an address */
const isLoopback = ({ address }: AddressInfo) =>
  address.startsWith("127.") || address === "::1";

// eslint-disable-next-line max-statements
export async function serve(prompt?: string, options: ServeOptions = {}) {
  // The id names the session's file: not a path, the index's name or a
  // Windows device name
  const trimmedId = options.id?.trim();
  try {
    if (trimmedId && !isValidSessionId(trimmedId)) {
      throw new Error(
        `--id ${JSON.stringify(trimmedId)} can't name a session: ${SESSION_ID_RULE}`,
      );
    }
    configureAgentLoopLimits(options);
    configureMaxSubagents(options.maxSubagents);
  } catch (error) {
    console.error(chalk.red(formatError(error)));
    await gracefulExit(1);
    return;
  }
  // Set agent ID for error reporting if provided
  setAgentId(options.id);
  setSessionEffort(options.effort?.toLowerCase());

  // Check if prompt should come from stdin instead of parameter
  let actualPrompt = prompt;
  if (!prompt) {
    // Try to read from stdin (for piped input like: cat file | cn serve)
    const stdinInput = readStdinSync();
    if (stdinInput) {
      actualPrompt = stdinInput;
    }
  }

  const timeoutSeconds = parseInt(options.timeout || "300", 10);
  const timeoutMs = timeoutSeconds * 1000;
  const port = parseInt(options.port || "8000", 10);
  const host = options.host || "127.0.0.1";

  // Initialize services with tool permission overrides
  const { permissionOverrides } = processCommandFlags(options);
  configureServeSettings(options);

  await initializeServices({
    // A read-only server cannot accept a restore, even from a resumed chat.
    options: options.readonly ? { ...options, snapshots: false } : options,
    toolPermissionOverrides: permissionOverrides,
    headless: true, // Skip onboarding in serve mode
    // Tool calls are approved through POST /permission
    approvalsAvailable: true,
  });
  // As in the TUI: a prepared checkpoint summary waits for the next message,
  // and background subagents go on between turns
  keepPreparationsAcrossTurns();
  keepSubagentsAcrossRuns();

  // Get initialized services from the service container
  const [configState, modelState, permissionsState, agentFileState] =
    await Promise.all([
      getService<ConfigServiceState>(SERVICE_NAMES.CONFIG),
      getService<ModelServiceState>(SERVICE_NAMES.MODEL),
      getService<ToolPermissionServiceState>(SERVICE_NAMES.TOOL_PERMISSIONS),
      getService<AgentFileServiceState>(SERVICE_NAMES.AGENT_FILE),
    ]);

  if (!configState.config || !modelState.llmApi || !modelState.model) {
    throw new Error("Failed to initialize required services");
  }

  const { config, llmApi, model } = {
    config: configState.config,
    llmApi: modelState.llmApi,
    model: modelState.model,
  };

  // Log configuration information
  const assistantName = config.name;
  const modelProvider = model.provider;
  const modelName = model.model;

  console.log(chalk.blue(`\nConfiguration:`));
  console.log(chalk.dim(`  Assistant: ${assistantName}`));
  console.log(chalk.dim(`  Model: ${modelProvider}/${modelName}`));
  if (options.config) {
    console.log(chalk.dim(`  Config file: ${options.config}`));
  }

  // Initialize session with system message
  const systemMessage = await constructSystemMessage(
    permissionsState.currentMode,
    options.rule,
    undefined,
    true,
  );

  const initialHistory: ChatHistoryItem[] = [];
  if (systemMessage) {
    initialHistory.push({
      message: { role: "system" as const, content: systemMessage },
      contextItems: [],
    });
  }

  const session =
    trimmedId && trimmedId.length > 0
      ? loadOrCreateSessionById(trimmedId, initialHistory)
      : createSession(initialHistory);

  // Align ChatHistoryService with server session and enable remote mode
  try {
    await services.chatHistory.initialize(session, false);
  } catch {
    // Fallback: continue even if service init fails; stream will still work with arrays
  }

  // Initialize server state
  const state: ServerState = {
    session,
    config,
    model,
    llmApi,
    isProcessing: false,
    isCompacting: false,
    lastActivity: Date.now(),
    currentAbortController: null,
    serverRunning: true,
    pendingPermissions: [],
    readonly: !!options.readonly,
  };

  // A request is no longer pending once it is answered, or its run is
  // interrupted
  toolPermissionManager.on(
    "permissionResponse",
    ({ requestId }: { requestId: string }) => {
      state.pendingPermissions = state.pendingPermissions.filter(
        (pending) => pending.requestId !== requestId,
      );
    },
  );

  const syncSessionHistory = () => {
    try {
      state.session.history = services.chatHistory.getHistory();
    } catch (e) {
      logger.debug(
        `Failed to sync session history from ChatHistoryService: ${formatError(e)}`,
      );
    }
  };

  const stateSnapshot = () =>
    getCompleteStateSnapshot(
      state.session,
      state.isProcessing,
      messageQueue.getQueueLength(),
      state.pendingPermissions,
      backgroundSubagents(),
    );

  const storageSyncService = services.storageSync;
  let storageSyncActive = await storageSyncService.startFromOptions({
    storageOption: options.id,
    accessToken: null,
    syncSessionHistory,
    getCompleteStateSnapshot: stateSnapshot,
    isActive: () => state.serverRunning,
  });

  const stopStorageSync = () => {
    if (storageSyncActive) {
      storageSyncService.stop();
      storageSyncActive = false;
    }
  };

  // Record session start
  telemetryService.recordSessionStart();
  telemetryService.startActiveTime();

  const turns = serverTurns(state);
  const questions = new ServeQuestions();

  const app = express();
  // Pasted images travel as base64 and can total 50MB before encoding.
  app.use(express.json({ limit: "70mb" }));
  const context = serveContext();

  // GET /state - Return the current state
  app.get("/state", (req: Request, res: Response) => {
    state.lastActivity = Date.now();
    if (req.get("X-NextCLI-Questions") === "1") questions.poll();
    syncSessionHistory();
    const snapshot = stateSnapshot();
    snapshot.session.usage = getSessionUsage();
    // The client gets opaque restore choices, not the shadow git checkpoints.
    snapshot.session.history = snapshot.session.history.map(
      ({ checkpoint: _checkpoint, editorState: _editorState, ...item }) => item,
    );
    res.json({
      ...snapshot,
      pendingQuestion: questions.pending,
      undo: getUndoState(),
      mode: services.toolPermissions.getCurrentMode(),
      modelTitle: state.model.name || state.model.model,
      isCompacting: state.isCompacting,
      context: context(state.model),
    } satisfies ServeSnapshot);
  });

  app.post("/question", (req, res) => {
    state.lastActivity = Date.now();
    try {
      // Resolve the tool first, as in the local TUI. Only Ctrl+C ends the
      // turn; a skipped question or an expired poll lets the agent continue.
      if (questions.answer(req.body).dismissed) pause();
      res.json({ success: true });
    } catch (error) {
      res.status(400).json({ error: formatError(error) });
    }
  });

  // Session mutations, including disk restores, cannot overlap a turn.
  // /jobs is a read-only screen and stays available during one.
  app.post(
    ["/command", "/undo/preview", "/undo", "/redo"],
    async (req, res) => {
      state.lastActivity = Date.now();
      if (req.path === "/command" && req.body?.command === "jobs")
        return res.json({ jobs: true });
      if (turns.busy || !state.serverRunning) {
        return res
          .status(409)
          .json({ error: "Wait for the current turn to finish." });
      }
      try {
        const result = await turns.command(async () => {
          if (req.path === "/undo/preview") return previewUndo(req.body);
          if (req.path === "/undo") return { message: await undo(req.body) };
          if (req.path === "/redo") return { message: await redo(req.body) };
          return runServeCommand(state, req.body);
        });
        res.json(result);
      } catch (error) {
        res.status(400).json({ error: formatError(error) });
      }
    },
  );

  registerServeInputRoutes(app, state, turns);

  const pause = () => {
    // Background subagents go on, and their reports wait for the next message.
    turns.holdReports();
    state.currentAbortController?.abort();
    state.isProcessing = false;
  };
  app.post("/permission", permissionHandler(state, pause));

  // POST /pause - Pause the current agent run (like pressing escape in TUI)
  app.post("/pause", async (_req: Request, res: Response) => {
    state.lastActivity = Date.now();

    // Check if there's anything to pause
    if (!state.isProcessing && !state.isCompacting) {
      return res.json({
        success: false,
        message: "No active processing to pause",
      });
    }

    pause();

    res.json({
      success: true,
      message: "Agent run paused",
    });
  });

  // POST /subagents/:id/stop - Stop a background subagent
  app.post("/subagents/:id/stop", (req: Request, res: Response) => {
    state.lastActivity = Date.now();

    const { id } = req.params;
    if (!runningSubagents().some((subagent) => subagent.id === id)) {
      return res.status(404).json({ error: `No running subagent ${id}` });
    }
    stopSubagentsForUser(id);
    res.json({ success: true });
  });

  // GET /diff - Return git diff against main branch
  app.get("/diff", async (_req: Request, res: Response) => {
    state.lastActivity = Date.now();

    try {
      const diffResult = await getGitDiffSnapshot();

      if (!diffResult.repoFound) {
        res.status(404).json({
          error: "Not in a git repository or main branch doesn't exist",
          diff: "",
        });
        return;
      }

      res.json({
        diff: diffResult.diff,
      });
    } catch (error) {
      logger.error(`Git diff error: ${formatError(error)}`);
      res.status(500).json({
        error: `Failed to get git diff: ${formatError(error)}`,
        diff: "",
      });
    }
  });

  // Track intervals for cleanup
  let inactivityChecker: NodeJS.Timeout | null = null;

  /** Stops the turn and the background subagents, and starts no more turns */
  const stopServing = () => {
    state.serverRunning = false;
    stopStorageSync();
    if (inactivityChecker) {
      clearInterval(inactivityChecker);
      inactivityChecker = null;
    }
    state.currentAbortController?.abort();
    questions.dispose();
    dropSubagents();
  };

  const closeAndExit = () =>
    server.close(async () => {
      telemetryService.stopActiveTime();
      // The usage posted below includes the calls of what was stopped
      await stopPreparations();
      await subagentsSaved();

      // Update metadata one final time before exiting (with completion flag)
      try {
        const history = services.chatHistory?.getHistory();
        await updateAgentMetadata({ history, isComplete: true });
      } catch (err) {
        logger.debug("Failed to update metadata (non-critical)", err as any);
      }

      gracefulExit(0).catch((err) => {
        logger.error(`Graceful exit failed: ${formatError(err)}`);
        process.exit(1);
      });
    });

  // POST /exit - Gracefully shut down the server
  app.post("/exit", async (_req: Request, res: Response) => {
    console.log(
      chalk.yellow("\nReceived exit request, shutting down server..."),
    );

    // Respond immediately before shutting down
    res.json({
      message: "Server shutting down",
      success: true,
    });

    stopServing();

    // Give a moment for the response to be sent
    setTimeout(closeAndExit, 100);
  });

  const urlHost = isIPv6(host) ? `[${host}]` : host;
  const server = app.listen(port, host, async (error?: Error) => {
    if (error) {
      console.error(
        chalk.red(
          `Can't listen on ${urlHost}:${port}: ${formatError(error)}. Set another address with --host, or another port with --port.`,
        ),
      );
      await gracefulExit(1);
      return;
    }
    console.log(chalk.green(`Server started on http://${urlHost}:${port}`));
    if (!isLoopback(server.address() as AddressInfo)) {
      console.log(
        chalk.yellow(
          "Warning: there is no authentication. Anyone who can reach this address can give the agent tasks, approve its tool calls and save allow rules in ~/.continue/permissions.yaml for future sessions. They can also switch modes and configurations, resume chats, restore files, read workspace files named in @ mentions, and run ! shell commands on the host.",
        ),
      );
    }
    console.log(chalk.dim("Endpoints:"));
    console.log(chalk.dim("  GET  /state      - Get current agent state"));
    console.log(chalk.dim("  POST /command    - Run a session command"));
    console.log(chalk.dim("  POST /question   - Answer a question set"));
    console.log(chalk.dim("  POST /undo, /redo - Restore a turn"));
    console.log(
      chalk.dim(
        "  POST /message    - Send a message (body: { message, images?, shell? })",
      ),
    );
    console.log(
      chalk.dim("  GET  /files      - Search files in the serve workspace"),
    );
    console.log(
      chalk.dim(
        "  POST /edit       - Rewind to a message and send a replacement",
      ),
    );
    console.log(
      chalk.dim("  POST /files/refresh - Reindex the serve workspace"),
    );
    console.log(
      chalk.dim(
        "  POST /permission - Approve/reject tool (body: { requestId, approved, remember?, stopStream? })",
      ),
    );
    console.log(chalk.dim("  POST /pause      - Pause the current agent run"));
    console.log(
      chalk.dim("  POST /subagents/:id/stop - Stop a background subagent"),
    );
    console.log(
      chalk.dim("  GET  /diff       - Get git diff against main branch"),
    );
    console.log(
      chalk.dim("  POST /exit       - Gracefully shut down the server"),
    );
    console.log(
      chalk.dim(
        `\nServer will shut down after ${timeoutSeconds} seconds of inactivity`,
      ),
    );

    // If initial prompt provided, queue it for processing
    const initialPrompt = prependPrompt(
      agentFileState?.agentFile?.prompt,
      actualPrompt,
    );

    if (initialPrompt) {
      const existingHistory =
        (() => {
          try {
            return services.chatHistory.getHistory();
          } catch {
            return state.session.history;
          }
        })() ?? [];

      if (shouldQueueInitialPrompt(existingHistory, initialPrompt)) {
        logger.info(chalk.dim("\nProcessing initial prompt..."));
        await messageQueue.enqueueMessage(initialPrompt);
        void turns.run();
      } else {
        logger.info(
          chalk.dim(
            "Skipping initial prompt because existing conversation history was found.",
          ),
        );
      }
    }
  });

  // Check for inactivity and shutdown
  inactivityChecker = setInterval(() => {
    if (
      !turns.busy &&
      runningSubagents().length === 0 &&
      Date.now() - state.lastActivity > timeoutMs
    ) {
      console.log(
        chalk.yellow(
          `\nShutting down due to ${timeoutSeconds} seconds of inactivity`,
        ),
      );
      stopServing();
      closeAndExit();
    }
  }, 1000);

  // Handle graceful shutdown
  process.on("SIGINT", () => {
    console.log(chalk.yellow("\nShutting down server..."));
    stopServing();
    closeAndExit();
  });
}
