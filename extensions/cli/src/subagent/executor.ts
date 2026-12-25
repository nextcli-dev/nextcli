import { CLI_ASK_QUESTION_TOOL_NAME } from "@nextcli/ask-question";
import type { ChatHistoryItem } from "@nextcli/chat-contracts";

import type { ToolPermissions } from "../permissions/types.js";
import { services } from "../services/index.js";
import { ModelServiceState } from "../services/types.js";
import {
  type AgentLoopBudget,
  AgentLoopLimitError,
  type AgentLoopLimitKind,
} from "../stream/agentLoopLimits.js";
import type { ChildRun } from "../stream/runHistory.js";
import { readSessionPermissions } from "../stream/streamChatResponse.helpers.js";
import { streamChatResponse } from "../stream/streamChatResponse.js";
import type {
  StreamCallbacks,
  SubagentAsk,
  SubagentCall,
  SubagentUsage,
} from "../stream/streamChatResponse.types.js";
import { outputCapMessage } from "../stream/turnContinuation.js";
import { logger } from "../util/logger.js";

import { SubagentProgress } from "./progress.js";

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
  /** The run that starts the child: its calls count against its limits */
  parentBudget?: AgentLoopBudget;
  /**
   * Shows a request in the prompt of the run that starts the child. Without
   * it, nobody can approve the child's calls.
   */
  onPermissionRequest?: StreamCallbacks["onToolPermissionRequest"];
  /** The run's Subagent call that starts the child */
  toolCallId?: string;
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
  /** The child's run ended at the run's limit, or found no room to start */
  limitReached?: AgentLoopLimitKind;
  /** What the child's model calls used */
  usage: SubagentUsage;
  /** The child's prompt and conversation, for its transcript */
  transcript: { systemMessage: string; history: ChatHistoryItem[] };
}

/**
 * The child's system prompt: the session's, without the instructions for the
 * run's own output, then the subagent's own prompt
 */
async function buildAgentSystemMessage(
  agent: ModelServiceState,
): Promise<string> {
  const baseMessage = services.systemMessage
    ? await services.systemMessage.getSubagentSystemMessage(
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
 * Every item of the child's conversation. Its loop adds to the history it is
 * given in place, until a compaction replaces it: the items from then on, the
 * summary first, are in the loop's latest history.
 */
function wholeHistory(
  given: ChatHistoryItem[],
  latest: ChatHistoryItem[] | undefined,
): ChatHistoryItem[] {
  if (!latest || latest === given) {
    return given;
  }
  const kept = new Set(given);
  return [...given, ...latest.filter((item) => !kept.has(item))];
}

/**
 * Execute a subagent in a child session
 */
export async function executeSubAgent(
  options: SubAgentExecutionOptions,
): Promise<SubAgentResult> {
  const {
    agent: subAgent,
    prompt,
    abortController,
    onOutputUpdate,
    parentBudget,
    onPermissionRequest,
    toolCallId,
  } = options;

  // Its model calls are tagged with the Subagent call and add up on it
  const call: SubagentCall = {
    name: subAgent.model?.name ?? "",
    toolCallId: toolCallId ?? "",
    usage: { calls: 0, promptTokens: 0, completionTokens: 0, cost: 0 },
  };
  const chatHistory = [
    {
      message: {
        role: "user",
        content: prompt,
      },
      contextItems: [],
    },
  ] as ChatHistoryItem[];
  let child: ChildRun | undefined;
  const ended = (
    result: Omit<SubAgentResult, "usage" | "transcript">,
  ): SubAgentResult => ({
    ...result,
    usage: call.usage,
    transcript: {
      systemMessage: child?.systemMessage ?? "",
      history: wholeHistory(chatHistory, child?.history),
    },
  });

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
        // A child of an attended run asks through the run's prompt. With no
        // prompt, as in an unattended run, a call that needs approval is
        // refused.
        unattended: !!parent.unattended || !onPermissionRequest,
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

    // The child runs on its own history and system prompt: nothing it does
    // reaches the main session's history service
    child = {
      systemMessage: await buildAgentSystemMessage(subAgent),
      parentBudget,
      call,
    };

    // Shown under the Subagent call while the child runs
    const progress = new SubagentProgress();
    const showProgress = () => onOutputUpdate?.(progress.render());

    // The prompt says which subagent asks
    const subagent: SubagentAsk = {
      name: model.name,
      toolCallId: toolCallId ?? "",
    };
    const askUser: StreamCallbacks["onToolPermissionRequest"] =
      onPermissionRequest &&
      ((toolName, toolArgs, requestId, preview) =>
        onPermissionRequest(toolName, toolArgs, requestId, preview, subagent));

    // Execute the chat stream with child session
    const answer = await streamChatResponse(
      chatHistory,
      model,
      llmApi,
      abortController,
      {
        onContent: (content: string) => {
          progress.text(content);
          showProgress();
        },
        onToolStart: (toolName, toolArgs, toolCallId) => {
          progress.toolStarted(toolCallId, toolName, toolArgs);
          showProgress();
        },
        onToolResult: (_result, _toolName, status, toolCallId) => {
          progress.toolEnded(toolCallId, status);
          showProgress();
        },
        onToolError: (_error, _toolName, toolCallId) => {
          progress.toolEnded(toolCallId, "errored");
          showProgress();
        },
        onToolPermissionRequest: askUser,
      },
      false, // Not compacting
      childPermissions,
      undefined,
      child,
    );

    // An interrupted stream returns what the child had written so far
    if (abortController.signal.aborted) {
      logger.debug("Subagent execution interrupted", { agent: model?.name });
      return ended({
        success: false,
        response: answer ?? "",
        interrupted: true,
      });
    }

    // Its loop asked once more when the answer was empty
    const response = child.answer ?? "";

    logger.debug("Subagent execution completed", {
      agent: model?.name,
      responseLength: response.length,
    });

    if (!response.trim() && !child.limitReached) {
      return ended({
        success: false,
        response: "",
        // Its own calls: a summary may have run since it was cut off
        error:
          outputCapMessage(child.callEnds ?? []) ??
          "The subagent ended without an answer.",
      });
    }

    return ended({
      success: true,
      response,
      limitReached: child.limitReached,
    });
  } catch (error: any) {
    logger.error("Subagent execution failed", {
      agent: subAgent.model?.name,
      error: error.message,
    });

    return ended({
      success: false,
      response: "",
      error: error.message,
      interrupted: abortController.signal.aborted,
      // The run was past its limit: no call was left for the child
      limitReached:
        error instanceof AgentLoopLimitError ? error.limit : undefined,
    });
  }
}
