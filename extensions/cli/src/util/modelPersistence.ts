import { globalContext } from "./globalContext.js";

/**
 * Get the persisted model name for CLI from GlobalContext
 * Used for unauthenticated users
 */
export function getPersistedModelName(): string | null {
  return globalContext.get("cliSelectedModel") ?? null;
}

/**
 * Persist the model name for CLI to GlobalContext
 * Used for unauthenticated users
 */
export function persistModelName(modelName: string | null): void {
  globalContext.update("cliSelectedModel", modelName ?? undefined);
}
