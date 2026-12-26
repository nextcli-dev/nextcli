import * as os from "os";
import * as path from "path";

import {
  resolveSubagents,
  subagentFromConfigModel,
  type SubagentDefinition,
} from "@nextcli/subagent";

import { projectConfigDir } from "../projectConfigDir.js";
import { ModelService } from "../services/ModelService.js";
import type { ModelServiceState } from "../services/types.js";

import { readAgentFiles, warnOnce } from "./agentFiles.js";

/** A subagent the Subagent tool can start, and the model it runs on */
export interface Subagent {
  definition: SubagentDefinition;
  agent: ModelServiceState;
}

/**
 * The model a definition runs on: the configured model it names, or the
 * session's when it names none. A name that isn't a configured model (an
 * alias like `sonnet`, another tool's model id) gets the session's model and
 * a warning: a definition can't reach a model the user didn't configure.
 */
function subagentModel(
  definition: SubagentDefinition,
  modelState: ModelServiceState,
): ModelServiceState {
  if (!definition.model) {
    return modelState;
  }
  const configured = ModelService.getConfiguredModel(
    modelState,
    definition.model,
  );
  if (!configured) {
    warnOnce(
      `${definition.source}: model ${definition.model} isn't a model in your config; the subagent uses the session's model`,
    );
  }
  return configured ?? modelState;
}

/**
 * The subagents, read for each request. Sources in the order they are
 * checked, the first definition of a name winning:
 * 1. the project's `.claude/agents/*.md`, from projectConfigDir: a cn review
 *    worker reads the base commit's, which the change can't write;
 * 2. config.yaml models with the subagent role;
 * 3. only when config.yaml has none: `~/.claude/agents/*.md`, then
 *    `~/.cursor/agents/*.md`.
 */
export function listSubagents(modelState: ModelServiceState): Subagent[] {
  const configured = ModelService.getSubagentModels(modelState).map(
    ({ model }) =>
      subagentFromConfigModel({
        name: model.name,
        baseSystemMessage: model.chatOptions?.baseSystemMessage ?? "",
      }),
  );
  const sources = [
    readAgentFiles(path.join(projectConfigDir(), ".claude", "agents")),
    configured,
  ];
  if (!configured.length) {
    const home = os.homedir();
    sources.push(
      readAgentFiles(path.join(home, ".claude", "agents")),
      readAgentFiles(path.join(home, ".cursor", "agents")),
    );
  }
  const { subagents, warnings } = resolveSubagents(sources);
  warnings.forEach(warnOnce);
  return subagents.map((definition) => ({
    definition,
    agent: subagentModel(definition, modelState),
  }));
}
