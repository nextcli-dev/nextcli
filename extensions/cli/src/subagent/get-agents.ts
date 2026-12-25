import { subagentToolDescription } from "@nextcli/subagent";

import { ModelService } from "../services/ModelService.js";
import type { ModelServiceState } from "../services/types.js";

/**
 * Get an agent by name
 */
export function getSubagent(modelState: ModelServiceState, name: string) {
  return (
    ModelService.getSubagentModels(modelState).find(
      (model) => model.model.name === name,
    ) ?? null
  );
}

/**
 * Generate dynamic tool description listing available agents
 */
export function generateSubagentToolDescription(
  modelState: ModelServiceState,
): string {
  return subagentToolDescription(
    ModelService.getSubagentModels(modelState).map(({ model }) => ({
      name: model.name,
      description: model.chatOptions?.baseSystemMessage ?? "",
    })),
  );
}

export function getAgentNames(modelState: ModelServiceState): string[] {
  return ModelService.getSubagentModels(modelState).map(
    (model) => model.model.name,
  );
}
