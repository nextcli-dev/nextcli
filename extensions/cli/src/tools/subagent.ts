import { serviceContainer } from "../services/ServiceContainer.js";
import { ModelServiceState, SERVICE_NAMES } from "../services/types.js";
import { getCurrentSession } from "../session.js";
import { executeSubAgent } from "../subagent/executor.js";
import {
  generateSubagentToolDescription,
  getSubagent,
  getAgentNames as getSubagentNames,
} from "../subagent/get-agents.js";
import { SUBAGENT_TOOL_META } from "../subagent/index.js";
import { formatSubagentResult, SubagentStatus } from "../subagent/result.js";
import { writeSubagentTranscript } from "../subagent/transcript.js";
import { recordSubagentRun } from "../subagent/usage.js";
import { logger } from "../util/logger.js";

import { Tool, ToolRunContext } from "./types.js";

export const subagentTool = async (): Promise<Tool> => {
  const modelServiceState = await serviceContainer.get<ModelServiceState>(
    SERVICE_NAMES.MODEL,
  );

  return {
    ...SUBAGENT_TOOL_META,

    description: generateSubagentToolDescription(modelServiceState),

    parameters: {
      ...SUBAGENT_TOOL_META.parameters,
      properties: {
        ...SUBAGENT_TOOL_META.parameters.properties,
        subagent_name: {
          type: "string",
          description: `The type of specialized agent to use for this task. Available agents: ${
            modelServiceState
              ? getSubagentNames(modelServiceState).join(", ")
              : ""
          }`,
        },
      },
    },

    preprocess: async (args: any) => {
      const { description, subagent_name } = args;

      const agent = getSubagent(modelServiceState, subagent_name);
      if (!agent) {
        throw new Error(
          `Unknown agent type: ${subagent_name}. Available agents: ${getSubagentNames(
            modelServiceState,
          ).join(", ")}`,
        );
      }

      return {
        args,
        preview: [
          {
            type: "text",
            content: `Spawning ${agent.model.name} to: ${description}`,
          },
        ],
      };
    },

    run: async (args: any, context?: ToolRunContext) => {
      const { prompt, subagent_name } = args;

      logger.debug("subagent args", { args, context });

      // get agent configuration
      const agent = getSubagent(modelServiceState, subagent_name);
      if (!agent) {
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

      const startedAt = new Date().toISOString();
      const result = await executeSubAgent({
        agent,
        prompt,
        parentSessionId,
        abortController,
        onOutputUpdate: context?.showOutput,
        parentBudget: context?.budget,
        onPermissionRequest: context?.onPermissionRequest,
        toolCallId: context?.toolCallId,
      });
      // It never throws: a failure comes back as its result
      context?.signal?.removeEventListener("abort", stop);

      logger.debug("subagent result", { result });

      const status = result.interrupted
        ? SubagentStatus.Interrupted
        : result.limitReached
          ? SubagentStatus.Limit
          : result.success
            ? SubagentStatus.Completed
            : SubagentStatus.Failed;
      const name = agent.model.name;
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
