import type { ToolPolicy } from "@continuedev/terminal-security";

import type { AgentLoopBudget } from "../stream/agentLoopLimits.js";
import type { StreamCallbacks } from "../stream/streamChatResponse.types.js";

// JSON Schema compatible parameter definition. Nested nodes (array items, the
// properties of an item) often have no description, as in MCP tool schemas.
export interface ParameterSchema {
  type: string;
  description?: string;
  required?: string[];
  properties?: Record<string, ParameterSchema>;
  items?: ParameterSchema;
  minItems?: number;
  maxItems?: number;
}

export interface ToolParametersSchema {
  type: "object";
  required?: string[];
  properties: Record<string, ParameterSchema>;
}

export interface ToolCallPreview {
  type: "text" | "diff" | "checklist";
  content: string;
  color?: string;
  paddingLeft?: number;
}

export interface PreprocessToolCallResult {
  preview?: ToolCallPreview[];
  args: Record<string, any>;
  context?: { toolCallId: string };
}

export interface ToolRunContext {
  toolCallId: string;
  /**
   * Number of tool calls being executed in parallel.
   * Tools should divide their output limits by this number to avoid context overflow.
   */
  parallelToolCallCount: number;
  /**
   * Aborted when the turn is interrupted (e.g. SIGINT). Long-running tools
   * should stop and clean up their child processes.
   */
  signal?: AbortSignal;
  /**
   * Shows the call's output so far while it runs, in its run's history: the
   * main session's, or a subagent's own
   */
  showOutput?: (output: string) => void;
  /** The run's limits: a subagent the call starts counts against them */
  budget?: AgentLoopBudget;
  /**
   * Shows a permission request in the run's prompt, when someone can answer
   * it: a subagent the call starts asks through it
   */
  onPermissionRequest?: StreamCallbacks["onToolPermissionRequest"];
}

export interface Tool {
  name: string;
  displayName: string;
  description: string;
  parameters: ToolParametersSchema;
  preprocess?: (args: any) => Promise<PreprocessToolCallResult>;
  run: (args: any, context?: ToolRunContext) => Promise<string>;
  readonly?: boolean; // Indicates if the tool is readonly
  isBuiltIn: boolean;
  evaluateToolCallPolicy?: (
    basePolicy: ToolPolicy,
    parsedArgs: Record<string, unknown>,
    options?: {
      /** Approve only calls the tool judges safe on its own; the rest need permission */
      strict?: boolean;
      /** The directory the call runs in, when it isn't the process's (a command after a leading `cd`) */
      cwd?: string;
    },
  ) => ToolPolicy;
  /**
   * True when this call must be approved by a person even if a policy allows
   * it: it prompts interactively and is refused in headless mode.
   */
  requiresHumanApproval?: (parsedArgs: Record<string, unknown>) => boolean;
  /**
   * True when only calls of this same tool may run beside a call of it. Such
   * calls, next to each other in a response, run together: they start once
   * the calls before them are done, and the calls after them are preprocessed
   * and started once they are done, since they may change what those act on.
   */
  runsApart?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: any;
  argumentsStr: string;
  startNotified: boolean;
  extra_content?: Record<string, unknown>;
}

export interface PreprocessedToolCall extends ToolCall {
  tool: Tool;
  preprocessResult?: PreprocessToolCallResult;
}
