import {
  formatSubagentResult,
  subagentNameDescription,
  SubagentStatus,
  subagentToolDescription,
} from "@nextcli/subagent";

import { serviceContainer } from "../services/ServiceContainer.js";
import { ModelServiceState, SERVICE_NAMES } from "../services/types.js";
import { getCurrentSession } from "../session.js";
import { executeSubAgent } from "../subagent/executor.js";
import { listSubagents } from "../subagent/get-agents.js";
import { SUBAGENT_TOOL_META } from "../subagent/index.js";
import {
  getMaxSubagents,
  SUBAGENT_WAITING,
  withSubagentSlot,
} from "../subagent/slots.js";
import { writeSubagentTranscript } from "../subagent/transcript.js";
import { recordSubagentRun } from "../subagent/usage.js";
import { logger } from "../util/logger.js";

import { Tool, ToolRunContext } from "./types.js";

/**
 * The Subagent tool, built with the tools for each request, or undefined when
 * there is no subagent to start
 */
export const subagentTool = async (): Promise<Tool | undefined> => {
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
    ),

    parameters: {
      ...SUBAGENT_TOOL_META.parameters,
      properties: {
        ...SUBAGENT_TOOL_META.parameters.properties,
        subagent_name: {
          type: "string",
          description: subagentNameDescription(names),
        },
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
      const { prompt, subagent_name } = args;

      logger.debug("subagent args", { args, context });

      const subagent = getSubagent(subagent_name);
      if (!subagent) {
        throw new Error(`Unknown agent type: ${subagent_name}`);
      }

      // The history service has a session id only in cn serve; the session
      // itself always has one
      const parentSessionId = getCurrentSession().sessionId;

      // Interrupting the turn stops the child: its model call and its tools
      const abortController = new AbortController();
      const stop = () => abortController.abort();
      context?.signal?.addEventListener("abort", stop, { once: true });
      if (context?.signal?.aborted) {
        stop();
      }

      let startedAt = "";
      const result = await withSubagentSlot(
        () => {
          startedAt = new Date().toISOString();
          return executeSubAgent({
            ...subagent,
            prompt,
            parentSessionId,
            abortController,
            onOutputUpdate: context?.showOutput,
            parentBudget: context?.budget,
            onPermissionRequest: context?.onPermissionRequest,
            toolCallId: context?.toolCallId,
          });
        },
        {
          signal: context?.signal,
          onWait: () => context?.showOutput?.(SUBAGENT_WAITING),
        },
      );
      // Reached after a failure too: it comes back as the result. Only an
      // interrupted wait throws, and that abort has removed the listener.
      context?.signal?.removeEventListener("abort", stop);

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
        status,
        report: result.response,
        error: result.error,
        limit: result.limitReached,
        usage: result.usage,
        transcript,
      });
    },
  };
};
