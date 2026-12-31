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
import { startInBackground } from "../subagent/background.js";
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
import { recordSubagentRun } from "../subagent/usage.js";
import { logger } from "../util/logger.js";

import { ToolInterruptedError } from "./toolInterruptedError.js";
import { Tool, ToolRunContext } from "./types.js";

/** Runs a subagent once it has a slot, and gives its result for the model */
async function runSubagent(
  subagent: ReturnType<typeof listSubagents>[number],
  prompt: string,
  run: {
    controller: AbortController;
    context?: ToolRunContext;
    background?: BackgroundSubagent;
  },
): Promise<string> {
  const { controller, context, background } = run;
  // The history service has a session id only in cn serve; the session
  // itself always has one
  const parentSessionId = getCurrentSession().sessionId;

  let startedAt = "";
  const result = await withSubagentSlot(
    () => {
      startedAt = new Date().toISOString();
      return executeSubAgent({
        ...subagent,
        prompt,
        parentSessionId,
        abortController: controller,
        onOutputUpdate: context?.showOutput,
        parentBudget: context?.budget,
        onPermissionRequest: context?.onPermissionRequest,
        toolCallId: context?.toolCallId,
      });
    },
    {
      signal: controller.signal,
      onWait: () => context?.showOutput?.(SUBAGENT_WAITING),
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
  const toolCallId = context?.toolCallId ?? "";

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
    background,
    status,
    report: result.response,
    error: result.error,
    limit: result.limitReached,
    usage: result.usage,
    transcript,
  });
}

/** A background subagent's report, also when it was stopped before it started */
async function runInBackground(
  background: BackgroundSubagent,
  run: () => Promise<string>,
): Promise<string> {
  try {
    return await run();
  } catch (error) {
    const interrupted = error instanceof ToolInterruptedError;
    return formatSubagentResult({
      name: background.name,
      background,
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
 * Whether this run can leave subagents in the background: `cn -p`, which
 * waits for them before its final answer. With one at a time, a background
 * subagent would run beside the main agent, which that setting rules out.
 */
export function offersBackgroundSubagents(isHeadless: boolean): boolean {
  return isHeadless && getMaxSubagents() > 1;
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

      if (
        background &&
        (args.background === true || subagent.definition.background)
      ) {
        const { name } = subagent.definition;
        return subagentStarted(
          startInBackground(
            { name, task: String(description) },
            (started, controller) =>
              runInBackground(started, () =>
                trackSubagentRun(
                  runSubagent(subagent, args.prompt, {
                    controller,
                    // Not shown under its call, which is over
                    context: context && { ...context, showOutput: undefined },
                    background: started,
                  }),
                ),
              ),
          ),
        );
      }

      // Interrupting the turn stops the child: its model call and its tools
      const controller = new AbortController();
      const stop = () => controller.abort();
      context?.signal?.addEventListener("abort", stop, { once: true });
      if (context?.signal?.aborted) {
        stop();
      }
      try {
        return await trackSubagentRun(
          runSubagent(subagent, args.prompt, { controller, context }),
        );
      } finally {
        context?.signal?.removeEventListener("abort", stop);
      }
    },
  };
};
