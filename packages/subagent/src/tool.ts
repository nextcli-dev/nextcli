/** The Subagent tool's name in cn */
export const CLI_SUBAGENT_TOOL_NAME = "Subagent";

/** Replaced by subagentToolDescription once the subagents are known */
export const SUBAGENT_TOOL_DESCRIPTION =
  "Use a subagent to handle a specialized task.";

export interface SubagentToolParameters {
  type: "object";
  required: string[];
  /** Each has a `type`: Gemini rejects a schema node without one */
  properties: Record<string, { type: "string"; description: string }>;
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

/** A subagent as the tool's description lists it */
export interface SubagentListing {
  name: string;
  description: string;
}

/** The tool's description, listing the subagents the model can pick */
export function subagentToolDescription(agents: SubagentListing[]): string {
  const agentList = agents
    .map((agent) => `  - ${agent.name}: ${agent.description}`)
    .join("\n");

  return `Launch a specialized subagent to handle a specific task.

Here are the available subagents:
${agentList}
`;
}

/** The subagent_name parameter's description, naming the subagents */
export function subagentNameDescription(names: string[]): string {
  return `${SUBAGENT_TOOL_PARAMETERS.properties.subagent_name.description} Available agents: ${names.join(", ")}`;
}
