import { ModelConfig } from "@nextcli/config-yaml";
import type { ChatCompletionTool } from "openai/resources/chat/completions.mjs";

import type {
  PermissionMode,
  ToolPermissionsSource,
} from "../permissions/types.js";
import { services } from "../services/index.js";
import { quizService } from "../services/QuizService.js";
import { applyChatCompletionToolOverrides } from "../tools/applyToolOverrides.js";
import { logger } from "../util/logger.js";

import { getRequestTools } from "./handleToolCalls.js";
import type { ChildRun } from "./runHistory.js";

/**
 * The tools a normal request carries, with the model's overrides. Compaction
 * sizes its summary with them.
 */
export async function requestTools(
  model: ModelConfig,
  isHeadless: boolean,
  getPermissions?: ToolPermissionsSource,
): Promise<ChatCompletionTool[]> {
  return applyChatCompletionToolOverrides(
    await getRequestTools(isHeadless, getPermissions),
    model.chatOptions?.toolOverrides,
  );
}

export interface Prefix {
  systemMessage: string;
  tools: ChatCompletionTool[];
}

/**
 * The system message and tools of one user turn's requests. Built once per
 * turn, so each request starts with the bytes the previous request cached
 * at the provider; a file the agent edits mid-turn (AGENTS.md, a rule or
 * skill) applies from the next user message. A mode switch or a change to
 * the permission policies builds them again, and so does a change to the
 * MCP tools or a client gaining or losing the ability to answer questions. A
 * subagent's permissions are derived from the session's, so the session's
 * state is the key for both; its system message is its own. A rebuild that
 * gives the same bytes still hits the provider's cache.
 *
 * A compaction's summary request is given the turn's prefix, which the
 * summary was fit to, and sends it as it is: the cache it reads is the
 * turn's, and the files the agent may have edited aren't read again.
 */
export function turnPrefix(turn: {
  model: ModelConfig;
  isHeadless: boolean;
  getPermissions?: ToolPermissionsSource;
  given?: Prefix;
  child?: ChildRun;
}): () => Promise<Prefix> {
  const { given } = turn;
  if (given) {
    return async () => given;
  }
  let built:
    | (Prefix & {
        mode: PermissionMode;
        permissions: unknown;
        mcp: unknown;
        canAsk: boolean;
      })
    | undefined;
  return async () => {
    const { currentMode, permissions } = services.toolPermissions.getState();
    // Replaced by every MCP state update, kept by the state's shallow copy
    const mcp = services.mcp.getState().tools;
    const canAsk =
      !turn.isHeadless && !turn.child && quizService.canAskQuestions();
    if (
      built?.mode !== currentMode ||
      built.permissions !== permissions ||
      built.mcp !== mcp ||
      built.canAsk !== canAsk
    ) {
      built = {
        mode: currentMode,
        permissions,
        mcp,
        canAsk,
        systemMessage:
          turn.child?.systemMessage ??
          (await services.systemMessage.getSystemMessage(currentMode)),
        tools: await requestTools(
          turn.model,
          turn.isHeadless,
          turn.getPermissions,
        ),
      };
    }
    logger.debug("Tools prepared", {
      toolCount: built.tools.length,
      toolNames: built.tools.map((t) => t.function.name),
    });
    return built;
  };
}
