import type { CatalogModel } from "./catalogTypes.js";

/**
 * NextCLI's own descriptions of models the models.dev snapshot
 * (generated/catalog.ts) doesn't list yet, in the same shape and under the
 * same models.dev provider ids. The sync never writes this file.
 *
 * findCatalogModel prefers an exact match in either catalog to a variant
 * match, and models.dev to this file at the same strength. Above each entry,
 * say where its values come from and when they were read. Delete an entry
 * once models.dev lists the model: the weekly sync pull request lists it.
 * Move a value that was checked live and that models.dev lacks to
 * openai-adapters' catalogOverrides.ts.
 *
 * Dated, `-preview` and `-thinking` ids reach an entry through the variant
 * rule (variantSuffix) and take its limits and prices. Add the variant as
 * its own entry when its source gives different ones.
 *
 * Leave out what the source doesn't say. On an OpenAI-compatible (generic)
 * endpoint, an absent `efforts` makes the menu offer guessed levels marked
 * as a guess.
 */
export const SUPPLEMENT: Record<string, Record<string, CatalogModel>> = {};
