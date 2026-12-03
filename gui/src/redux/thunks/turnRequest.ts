import { LLMFullCompletionOptions, ModelDescription, Tool } from "core";
import type { ResolvedModelSettings } from "core/llm/modelSettings";
import { modelSupportsNativeTools } from "core/llm/toolSupport";
import { applyToolOverrides } from "core/tools/applyToolOverrides";
import { addSystemMessageToolsToSystemMessage } from "core/tools/systemMessageTools/buildToolsSystemMessage";
import { SystemMessageToolCodeblocksFramework } from "core/tools/systemMessageTools/toolCodeblocks";

import { selectActiveTools } from "../selectors/selectActiveTools";
import {
  missingChatModelError,
  selectSelectedChatModel,
} from "../slices/configSlice";
import { selectModelSettings } from "../slices/modelSettingsSlice";
import type { AppThunkDispatch, RootState } from "../store";
import { getBaseSystemMessage } from "../util/getBaseSystemMessage";
import { loadModelSettings } from "./modelSettings";

/**
 * Adds the model menu settings to the completion options: effort, thinking
 * mode, fast mode and a context window other than the model's own. Core
 * turns them into each provider's request fields.
 */
export function buildModelControlOptions(
  baseOptions: LLMFullCompletionOptions,
  settings: ResolvedModelSettings | undefined,
  model: ModelDescription,
): LLMFullCompletionOptions {
  if (!settings) {
    return baseOptions;
  }
  const defaultContext = model.controls?.defaultContextLength;
  return {
    ...baseOptions,
    ...(settings.thinking && { thinking: settings.thinking }),
    ...(settings.effort && { reasoningEffort: settings.effort }),
    ...(settings.fast && { fast: true }),
    ...(defaultContext !== undefined &&
      settings.contextLength !== defaultContext && {
        contextLength: settings.contextLength,
      }),
  };
}

/** What a request of the current turn is built from */
export interface TurnRequest {
  model: ModelDescription;
  /** The mode's tools, with the model's overrides applied */
  activeTools: Tool[];
  /** Set when the model gets its tools in the system message */
  systemToolsFramework?: SystemMessageToolCodeblocksFramework;
  /** Native tools and the model menu settings */
  completionOptions: LLMFullCompletionOptions;
  /** The mode's prompt, before rules and tool instructions */
  baseSystemMessage: string;
  /** The base prompt with the system-message tool instructions, if any */
  systemMessage: string;
  /** The part `systemMessage` adds to the base prompt */
  toolInstructions: string;
  thinkingHidden: boolean;
}

/**
 * Settings load when the config does; if the first message is sent before
 * that finishes, the request waits for them so it uses the saved settings.
 * Undefined when there is nothing to wait for, so a caller only yields when
 * it must.
 */
export function loadMissingModelSettings(
  state: RootState,
  dispatch: AppThunkDispatch,
): Promise<unknown> | undefined {
  const model = selectSelectedChatModel(state);
  return model && !selectModelSettings(state, model) && model.controls
    ? dispatch(loadModelSettings())
    : undefined;
}

/**
 * The model, tools, options and system prompt a request of this turn uses:
 * what streamNormalInput sends, and what a manual checkpoint must send too
 * so the provider reads it from its cache. Call `loadMissingModelSettings`
 * first.
 */
export function turnRequestOf(state: RootState): TurnRequest {
  const model = selectSelectedChatModel(state);
  if (!model) {
    throw missingChatModelError(state.config.configError);
  }

  // Get tools and apply model-level overrides (disabled, description, etc.)
  let activeTools = selectActiveTools(state);
  if (model.toolOverrides?.length) {
    const { tools: overriddenTools, errors } = applyToolOverrides(
      activeTools,
      model.toolOverrides,
    );
    activeTools = overriddenTools;
    for (const error of errors) {
      if (!error.fatal) {
        console.warn(`Tool override warning: ${error.message}`);
      }
    }
  }

  // Use the centralized selector to determine if system message tools should be used
  const useNativeTools = state.config.config.experimental
    ?.onlyUseSystemMessageTools
    ? false
    : modelSupportsNativeTools(model);
  const systemToolsFramework = !useNativeTools
    ? new SystemMessageToolCodeblocksFramework()
    : undefined;

  // Construct completion options
  let completionOptions: LLMFullCompletionOptions = {};
  if (useNativeTools && activeTools.length > 0) {
    completionOptions = {
      tools: activeTools,
    };
  }

  const modelSettings = selectModelSettings(state, model);
  completionOptions = buildModelControlOptions(
    completionOptions,
    modelSettings,
    model,
  );

  const baseSystemMessage = getBaseSystemMessage(
    state.session.mode,
    model,
    activeTools,
  );
  const systemMessage = systemToolsFramework
    ? addSystemMessageToolsToSystemMessage(
        systemToolsFramework,
        baseSystemMessage,
        activeTools,
      )
    : baseSystemMessage;
  const toolInstructions =
    systemMessage.length > baseSystemMessage.length &&
    systemMessage.startsWith(baseSystemMessage)
      ? systemMessage.slice(baseSystemMessage.length)
      : "";

  return {
    model,
    activeTools,
    systemToolsFramework,
    completionOptions,
    baseSystemMessage,
    systemMessage,
    toolInstructions,
    thinkingHidden: modelSettings?.thinking === "hidden",
  };
}
