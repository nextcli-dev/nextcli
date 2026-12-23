/** The `sharedConfig` keys a damaged globalContext.json must not lose. */
export interface SalvagedSharedConfig {
  allowAnonymousTelemetry?: boolean;
  disableIndexing?: boolean;
  disableSessionTitles?: boolean;
  disableAutocompleteInFiles?: string[];
}

const BOOLEAN_KEYS = [
  "allowAnonymousTelemetry",
  "disableIndexing",
  "disableSessionTitles",
] as const;

/** Keeps the security-sensitive keys of a damaged `sharedConfig` that still have the right type. */
export function salvageSharedConfig(
  sharedConfig: unknown,
): SalvagedSharedConfig {
  const salvaged: SalvagedSharedConfig = {};
  if (typeof sharedConfig !== "object" || sharedConfig === null) {
    return salvaged;
  }
  const config = sharedConfig as Record<string, unknown>;
  for (const key of BOOLEAN_KEYS) {
    const value = config[key];
    if (typeof value === "boolean") {
      salvaged[key] = value;
    }
  }
  const files = config.disableAutocompleteInFiles;
  if (Array.isArray(files) && files.every((f) => typeof f === "string")) {
    salvaged.disableAutocompleteInFiles = files;
  }
  return salvaged;
}

/** `JsonFile` salvage for globalContext.json: recovers `sharedConfig` from a file that no longer parses. */
export function salvageGlobalContext(data: string): Record<string, unknown> {
  const match = data.match(/"sharedConfig"\s*:\s*({[^}]*})/);
  if (!match) {
    return {};
  }
  try {
    const sharedConfig = salvageSharedConfig(JSON.parse(match[1]));
    return Object.keys(sharedConfig).length > 0 ? { sharedConfig } : {};
  } catch {
    return {};
  }
}
