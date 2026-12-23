import { ModelRole } from "@nextcli/config-yaml";
import {
  JsonFile,
  salvageGlobalContext,
  salvageSharedConfig,
} from "@nextcli/local-state";
import {
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import { sharedConfigSchema, SharedConfigSchema } from "../config/sharedConfig";

import { getGlobalContextFilePath } from "./paths";

const contextFile = new JsonFile<GlobalContextType>(
  getGlobalContextFilePath,
  salvageGlobalContext,
);

export type GlobalContextModelSelections = Partial<
  Record<ModelRole, string | null>
>;

export type GlobalContextType = {
  indexingPaused: boolean;
  lastSelectedProfileForWorkspace: {
    [workspaceIdentifier: string]: string | null;
  };
  lastSelectedOrgIdForWorkspace: {
    [workspaceIdentifier: string]: string | null;
  };
  selectedModelsByProfileId: {
    [profileId: string]: GlobalContextModelSelections;
  };
  cliSelectedModel?: string;
  /**
   * Model menu settings per `provider/model`, shared by the CLI and the IDE
   * extensions (see core/llm/modelSettings.ts)
   */
  cliModelSettings?: {
    [modelKey: string]: {
      effort?: string;
      /** off, hidden or shown */
      thinking?: "off" | "hidden" | "shown";
      /** Older setting, read when thinking isn't set */
      showThinking?: boolean;
      fast?: boolean;
      contextLength?: number;
    };
  };

  hasAlreadyCreatedAPromptFile: boolean;
  hasShownUnsupportedPlatformWarning: boolean;
  /** The user chose "Don't show again" on the legacy index data notice */
  hasDismissedLegacyEmbeddingsCleanup: boolean;
  showConfigUpdateToast: boolean;
  sharedConfig: SharedConfigSchema;
  shownDeprecatedProviderWarnings: { [providerTitle: string]: boolean };
  autoUpdateCli: boolean;
  mcpOauthStorage: {
    [serverUrl: string]: {
      clientInformation?: OAuthClientInformationFull;
      tokens?: OAuthTokens;
      codeVerifier?: string;
    };
  };
};

/**
 * A way to persist global state
 */
export class GlobalContext {
  update<T extends keyof GlobalContextType>(
    key: T,
    value: GlobalContextType[T],
  ) {
    contextFile.update(key, value);
  }

  get<T extends keyof GlobalContextType>(
    key: T,
  ): GlobalContextType[T] | undefined {
    return contextFile.get(key);
  }

  getSharedConfig(): SharedConfigSchema {
    const sharedConfig = this.get("sharedConfig") ?? {};
    const result = sharedConfigSchema.safeParse(sharedConfig);
    if (result.success) {
      return result.data;
    } else {
      // in case of damaged shared config, repair it
      // Attempt to salvage any values that are security concerns
      console.error("Failed to load shared config, salvaging...", result.error);
      const salvagedConfig = salvageSharedConfig(sharedConfig);
      this.update("sharedConfig", salvagedConfig);
      return salvagedConfig;
    }
  }

  updateSharedConfig(
    newValues: Partial<SharedConfigSchema>,
  ): SharedConfigSchema {
    const currentSharedConfig = this.getSharedConfig();
    const updatedSharedConfig = { ...currentSharedConfig, ...newValues };
    this.update("sharedConfig", updatedSharedConfig);
    return updatedSharedConfig;
  }

  updateSelectedModel(
    profileId: string,
    role: ModelRole,
    title: string | null,
  ): GlobalContextModelSelections {
    const currentSelections = this.get("selectedModelsByProfileId") ?? {};
    const forProfile = currentSelections[profileId] ?? {};
    const newSelections = { ...forProfile, [role]: title };

    this.update("selectedModelsByProfileId", {
      ...currentSelections,
      [profileId]: newSelections,
    });
    return newSelections;
  }
}
