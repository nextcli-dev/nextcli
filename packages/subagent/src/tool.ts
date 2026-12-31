/** The Subagent tool's name in cn */
export const CLI_SUBAGENT_TOOL_NAME = "Subagent";

/** The name in cn of the tool that stops a background subagent */
export const CLI_STOP_SUBAGENT_TOOL_NAME = "StopSubagent";

/** Replaced by subagentToolDescription once the subagents are known */
export const SUBAGENT_TOOL_DESCRIPTION =
  "Use a subagent to handle a specialized task.";

export interface SubagentToolParameters {
  type: "object";
  required: string[];
  /** Each has a `type`: Gemini rejects a schema node without one */
  properties: Record<
    string,
    { type: "string" | "boolean"; description: string }
  >;
}

export const SUBAGENT_TOOL_PARAMETERS: SubagentToolParameters = {
  type: "object",
  required: ["description", "prompt", "subagent_name"],
  properties: {
    description: {
      type: "string",
      description: "A short description of the task",
    },
    prompt: {
      type: "string",
      description: "The task for the agent to perform",
    },
    subagent_name: {
      type: "string",
      description: "The type of specialized agent to use for this task.",
    },
  },
};

/** The Subagent tool's `background` parameter, where a run offers it */
export const SUBAGENT_BACKGROUND_PARAMETER: SubagentToolParameters["properties"][string] =
  {
    type: "boolean",
    description:
      "Set to true to go on with other work while the subagent runs. Its report comes in a later message.",
  };

export const STOP_SUBAGENT_TOOL_DESCRIPTION =
  "Stop a background subagent whose work is no longer needed. Returns the last text it finished writing. The files it changed stay changed.";

export const STOP_SUBAGENT_TOOL_PARAMETERS: SubagentToolParameters = {
  type: "object",
  required: ["id"],
  properties: {
    id: {
      type: "string",
      description: "The id the Subagent tool returned when it started",
    },
  },
};

/** A subagent as the tool's description lists it */
export interface SubagentListing {
  name: string;
  description: string;
  /** It runs in the background without being asked to */
  background?: boolean;
}

/**
 * The tool's description, listing the subagents the model can pick, and
 * saying how to run several at once when `maxParallel` allows it, and in the
 * background when the run offers that
 */
export function subagentToolDescription(
  agents: SubagentListing[],
  maxParallel = 1,
  background = false,
): string {
  const agentList = agents
    .map(
      (agent) =>
        `  - ${agent.name}: ${agent.description}${background && agent.background ? " (always runs in the background)" : ""}`,
    )
    .join("\n");

  const parallel =
    maxParallel > 1
      ? `
To work on independent tasks at the same time, call this tool several times in one response: up to ${maxParallel} subagents run at once, and further ones wait. They share one working directory, so never give two of them the same files to change. Start tasks that need another task's result in a later response.
`
      : "";

  const inBackground = background
    ? `
Without background, you wait for the subagent's report. Set background to true only when you have other work to do meanwhile: work that doesn't need the report or change the same files. Don't do the subagent's task yourself, and don't say it is done before its report comes. When you have nothing else to do, end your turn: you get the reports before your final answer.
`
    : "";

  return `Launch a specialized subagent to handle a specific task.

Here are the available subagents:
${agentList}
${parallel}${inBackground}`;
}

/** The subagent_name parameter's description, naming the subagents */
export function subagentNameDescription(names: string[]): string {
  return `${SUBAGENT_TOOL_PARAMETERS.properties.subagent_name.description} Available agents: ${names.join(", ")}`;
}
