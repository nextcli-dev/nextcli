import {
  type BackgroundSubagent,
  formatSubagentResult,
  SUBAGENT_BACKGROUND_PARAMETER,
  subagentNameDescription,
  subagentStarted,
  SubagentStatus,
  subagentToolDescription,
} from "@nextcli/subagent";

import { serviceContainer } from "../services/ServiceContainer.js";
import { ModelServiceState, SERVICE_NAMES } from "../services/types.js";
import { getCurrentSession } from "../session.js";
import {
  keepInBackground,
  showSubagentProgress,
  subagentsOutliveRuns,
  type SubagentTask,
} from "../subagent/background.js";
import { executeSubAgent } from "../subagent/executor.js";
import { listSubagents } from "../subagent/get-agents.js";
import { SUBAGENT_TOOL_META } from "../subagent/index.js";
import {
  getMaxSubagents,
  SUBAGENT_WAITING,
  withSubagentSlot,
} from "../subagent/slots.js";
import { writeSubagentTranscript } from "../subagent/transcript.js";
import { trackSubagentRun } from "../subagent/unsaved.js";
import { noSubagentUsage, recordSubagentRun } from "../subagent/usage.js";
import { backgroundSignalManager } from "../util/backgroundSignalManager.js";
import { emitMovableToolEnded, emitMovableToolStarted } from "../util/cli.js";
import { logger } from "../util/logger.js";

import { ToolInterruptedError } from "./toolInterruptedError.js";
import { Tool, ToolRunContext } from "./types.js";

/**
 * The background, once the call's run was left there: its id and task go in
 * the report, its asks say so, and its progress goes to the panel
 */
function inBackground(task: SubagentTask): BackgroundSubagent | undefined {
  return task.id
    ? { id: task.id, name: task.name, task: task.task }
    : undefined;
}

/** Runs a subagent once it has a slot, and gives its result for the model */
async function runSubagent(
  subagent: ReturnType<typeof listSubagents>[number],
  prompt: string,
  task: SubagentTask,
  context?: ToolRunContext,
): Promise<string> {
  const { controller, toolCallId, usage } = task;
  // The history service has a session id only in cn serve; the session
  // itself always has one
  const parentSessionId = getCurrentSession().sessionId;
  const show = (output: string) => {
    showSubagentProgress(task, output);
    // A call left to the background has its result, which this would replace
    if (!task.id) {
      context?.showOutput?.(output);
    }
  };
  const askUser = context?.onPermissionRequest;

  let startedAt = "";
  const result = await withSubagentSlot(
    () => {
      startedAt = new Date().toISOString();
      return executeSubAgent({
        ...subagent,
        prompt,
        parentSessionId,
        abortController: controller,
        onOutputUpdate: show,
        parentBudget: context?.budget,
        onPermissionRequest:
          askUser &&
          ((name, args, requestId, preview, ask) =>
            askUser(
              name,
              args,
              requestId,
              preview,
              ask && { ...ask, task: task.task, background: !!task.id },
            )),
        toolCallId: context?.toolCallId,
        usage,
      });
    },
    {
      signal: controller.signal,
      onWait: () => show(SUBAGENT_WAITING),
    },
  );

  logger.debug("subagent result", { result });

  const status = result.interrupted
    ? SubagentStatus.Interrupted
    : result.limitReached
      ? SubagentStatus.Limit
      : result.success
        ? SubagentStatus.Completed
        : SubagentStatus.Failed;
  const name = subagent.definition.name;

  // Saved in every mode, after an interrupt or a failure too
  const transcript = writeSubagentTranscript({
    name,
    toolCallId,
    parentSessionId,
    status,
    error: result.error,
    startedAt,
    endedAt: new Date().toISOString(),
    usage: result.usage,
    ...result.transcript,
  });
  recordSubagentRun({
    name,
    toolCallId,
    parentSessionId,
    status,
    ...result.usage,
  });

  return formatSubagentResult({
    name,
    background: inBackground(task),
    status,
    report: result.response,
    error: result.error,
    limit: result.limitReached,
    usage: result.usage,
    transcript,
  });
}

/** A background subagent's report, also when it was stopped before it started */
async function reportOf(
  task: SubagentTask,
  run: Promise<string>,
): Promise<string> {
  try {
    return await run;
  } catch (error) {
    const interrupted = error instanceof ToolInterruptedError;
    return formatSubagentResult({
      name: task.name,
      background: inBackground(task),
      status: interrupted ? SubagentStatus.Interrupted : SubagentStatus.Failed,
      report: "",
      error: interrupted
        ? "It was stopped before it started."
        : error instanceof Error
          ? error.message
          : String(error),
    });
  }
}

/**
 * The result of a call that waits for its subagent: the report, or what
 * `leave` gives when Ctrl+B moves the subagent to the background first
 */
async function waitOrLeave(
  run: Promise<string>,
  leave: () => string,
): Promise<string> {
  let moveToBackground = () => {};
  const moved = new Promise<string>((resolve) => {
    moveToBackground = () => resolve(leave());
    backgroundSignalManager.once("backgroundRequested", moveToBackground);
  });
  emitMovableToolStarted();
  try {
    return await Promise.race([run, moved]);
  } finally {
    emitMovableToolEnded();
    backgroundSignalManager.off("backgroundRequested", moveToBackground);
  }
}

/**
 * Whether this run can leave subagents in the background: `cn -p`, which
 * waits for them before its final answer, and the terminal UI, where they go
 * on between turns. With one at a time, a background subagent would run
 * beside the main agent, which that setting rules out.
 */
export function offersBackgroundSubagents(isHeadless: boolean): boolean {
  return (isHeadless || subagentsOutliveRuns()) && getMaxSubagents() > 1;
}

/**
 * The Subagent tool, built with the tools for each request, or undefined when
 * there is no subagent to start
 */
export const subagentTool = async (
  background = false,
): Promise<Tool | undefined> => {
  const modelServiceState = await serviceContainer.get<ModelServiceState>(
    SERVICE_NAMES.MODEL,
  );
  const subagents = listSubagents(modelServiceState);
  if (!subagents.length) {
    return undefined;
  }
  const names = subagents.map(({ definition }) => definition.name);
  const getSubagent = (name: string) =>
    subagents.find(({ definition }) => definition.name === name);

  return {
    ...SUBAGENT_TOOL_META,

    description: subagentToolDescription(
      subagents.map(({ definition }) => definition),
      getMaxSubagents(),
      background,
    ),

    parameters: {
      ...SUBAGENT_TOOL_META.parameters,
      properties: {
        ...SUBAGENT_TOOL_META.parameters.properties,
        subagent_name: {
          type: "string",
          description: subagentNameDescription(names),
        },
        ...(background && { background: SUBAGENT_BACKGROUND_PARAMETER }),
      },
    },

    preprocess: async (args: any) => {
      const { description, subagent_name } = args;

      if (!getSubagent(subagent_name)) {
        throw new Error(
          `Unknown agent type: ${subagent_name}. Available agents: ${names.join(", ")}`,
        );
      }

      return {
        args,
        preview: [
          {
            type: "text",
            content: `Spawning ${subagent_name} to: ${description}`,
          },
        ],
      };
    },

    run: async (args: any, context?: ToolRunContext) => {
      const { description, subagent_name } = args;

      logger.debug("subagent args", { args, context });

      const subagent = getSubagent(subagent_name);
      if (!subagent) {
        throw new Error(`Unknown agent type: ${subagent_name}`);
      }

      const task: SubagentTask = {
        name: subagent.definition.name,
        task: String(description),
        toolCallId: context?.toolCallId ?? "",
        controller: new AbortController(),
        startedAt: Date.now(),
        progress: "",
        usage: noSubagentUsage(),
        budget: context?.budget,
      };
      const start = () =>
        trackSubagentRun(runSubagent(subagent, args.prompt, task, context));
      const leave = (run: () => Promise<string>) =>
        subagentStarted(keepInBackground(task, () => reportOf(task, run())));

      if (
        background &&
        (args.background === true || subagent.definition.background)
      ) {
        return leave(start);
      }

      // While the turn waits for it, interrupting the turn stops the child:
      // its model call and its tools
      const stop = () => task.controller.abort();
      context?.signal?.addEventListener("abort", stop, { once: true });
      if (context?.signal?.aborted) {
        stop();
      }
      const run = start();
      try {
        return await (background
          ? waitOrLeave(run, () => leave(() => run))
          : run);
      } finally {
        context?.signal?.removeEventListener("abort", stop);
      }
    },
  };
};
