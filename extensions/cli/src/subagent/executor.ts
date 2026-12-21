import { CLI_ASK_QUESTION_TOOL_NAME } from "@nextcli/ask-question";
import type { ChatHistoryItem } from "core";

import type { ToolPermissions } from "../permissions/types.js";
import { services } from "../services/index.js";
import { ModelServiceState } from "../services/types.js";
import { readSessionPermissions } from "../stream/streamChatResponse.helpers.js";
import { streamChatResponse } from "../stream/streamChatResponse.js";
import { logger } from "../util/logger.js";

/**
 * Options for executing a subagent
 */
export interface SubAgentExecutionOptions {
  agent: ModelServiceState;
  prompt: string;
  parentSessionId: string;
  /** Aborted when the turn that started the child is interrupted */
  abortController: AbortController;
  onOutputUpdate?: (output: string) => void;
}

/**
 * Result from executing a subagent
 */
export interface SubAgentResult {
  success: boolean;
  /** The answer; when interrupted, the text the child had written */
  response: string;
  error?: string;
  /** The turn was interrupted while the child ran */
  interrupted?: boolean;
}

/**
 * Build system message for the agent
 */
async function buildAgentSystemMessage(
  agent: ModelServiceState,
  services: any,
): Promise<string> {
  const baseMessage = services.systemMessage
    ? await services.systemMessage.getSystemMessage(
        services.toolPermissions.getState().currentMode,
      )
    : "";

  const agentPrompt = agent.model?.chatOptions?.baseSystemMessage || "";

  // Combine base system message with agent-specific prompt
  if (agentPrompt) {
    return `${baseMessage}\n\n${agentPrompt}`;
  }

  return baseMessage;
}

/**
 * Execute a subagent in a child session
 */
export async function executeSubAgent(
  options: SubAgentExecutionOptions,
): Promise<SubAgentResult> {
  const { agent: subAgent, prompt, abortController, onOutputUpdate } = options;

  try {
    logger.debug("Starting subagent execution", {
      agent: subAgent.model?.name,
    });

    const { model, llmApi } = subAgent;
    if (!model || !llmApi) {
      throw new Error("Model or LLM API not available");
    }

    // The child runs under the main session's permissions, read for each
    // request so a mode switch applies. It cannot start another subagent or
    // ask the user questions: it works on a delegated task, and a question
    // from it would interrupt the main session's turn.
    // They are passed down its stream, not written over the main session's.
    const childPermissions = async (): Promise<ToolPermissions> => {
      const parent = await readSessionPermissions();
      return {
        ...parent,
        // Nobody can approve a child's call: its stream has no way to ask, so
        // a call that needs approval is refused as in an unattended run
        unattended: true,
        policies: [
          { tool: "Subagent", permission: "exclude" },
          { tool: CLI_ASK_QUESTION_TOOL_NAME, permission: "exclude" },
          // A delegated task has no conversation of its own to recall
          { tool: "SearchHistory", permission: "exclude" },
          { tool: "ReadHistory", permission: "exclude" },
          // Nor may it end the run or report on it: Exit ends the whole
          // process, and ReportFailure and UploadArtifact act for the main
          // session's agent. A child that fails reports to the main session.
          { tool: "Exit", permission: "exclude" },
          { tool: "ReportFailure", permission: "exclude" },
          { tool: "UploadArtifact", permission: "exclude" },
          ...parent.policies,
        ],
      };
    };

    // Build agent system message
    const systemMessage = await buildAgentSystemMessage(subAgent, services);

    // Store original system message function
    const originalGetSystemMessage = services.systemMessage?.getSystemMessage;

    // Store original ChatHistoryService ready state
    const chatHistorySvc = services.chatHistory;
    const originalIsReady =
      chatHistorySvc && typeof chatHistorySvc.isReady === "function"
        ? chatHistorySvc.isReady
        : undefined;

    // Override system message for this execution
    if (services.systemMessage) {
      services.systemMessage.getSystemMessage = async () => systemMessage;
    }

    // Temporarily disable ChatHistoryService to prevent it from interfering with child session
    if (chatHistorySvc && originalIsReady) {
      chatHistorySvc.isReady = () => false;
    }

    const chatHistory = [
      {
        message: {
          role: "user",
          content: prompt,
        },
        contextItems: [],
      },
    ] as ChatHistoryItem[];

    try {
      let accumulatedOutput = "";

      // Execute the chat stream with child session
      const answer = await streamChatResponse(
        chatHistory,
        model,
        llmApi,
        abortController,
        {
          onContent: (content: string) => {
            accumulatedOutput += content;
            if (onOutputUpdate) {
              onOutputUpdate(accumulatedOutput);
            }
          },
          onToolResult: (result: string) => {
            // todo: skip tool outputs - show tool names and params
            accumulatedOutput += `\n\n${result}`;
            if (onOutputUpdate) {
              onOutputUpdate(accumulatedOutput);
            }
          },
        },
        false, // Not compacting
        childPermissions,
      );

      // An interrupted stream returns what the child had written so far
      if (abortController.signal.aborted) {
        logger.debug("Subagent execution interrupted", { agent: model?.name });
        return { success: false, response: answer ?? "", interrupted: true };
      }

      // The last message (mostly) contains the important output to be submitted back to the main agent
      const lastMessage = chatHistory.at(-1);
      const response =
        typeof lastMessage?.message?.content === "string"
          ? lastMessage.message.content
          : "";

      logger.debug("Subagent execution completed", {
        agent: model?.name,
        responseLength: response.length,
      });

      return {
        success: true,
        response,
      };
    } finally {
      // Restore original system message function
      if (services.systemMessage && originalGetSystemMessage) {
        services.systemMessage.getSystemMessage = originalGetSystemMessage;
      }

      // Restore original ChatHistoryService ready state
      if (chatHistorySvc && originalIsReady) {
        chatHistorySvc.isReady = originalIsReady;
      }
    }
  } catch (error: any) {
    logger.error("Subagent execution failed", {
      agent: subAgent.model?.name,
      error: error.message,
    });

    return {
      success: false,
      response: "",
      error: error.message,
      interrupted: abortController.signal.aborted,
    };
  }
}
