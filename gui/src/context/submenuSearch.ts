import type { ContextSubmenuItemWithProvider } from "core";
import { deduplicateArray, splitCamelCaseAndNonAlphaNumeric } from "core/util";
import MiniSearch, { SearchOptions } from "minisearch";

export const MINISEARCH_OPTIONS: SearchOptions = {
  prefix: true,
  fuzzy: 2,
};

/** The index the @ dropdown searches for one submenu context provider */
export function createSubmenuMiniSearch(
  items: ContextSubmenuItemWithProvider[],
): MiniSearch<ContextSubmenuItemWithProvider> {
  const minisearch = new MiniSearch<ContextSubmenuItemWithProvider>({
    fields: ["title", "description"],
    storeFields: ["id", "title", "description", "providerTitle"],
    tokenize: (text) =>
      deduplicateArray(
        MiniSearch.getDefault("tokenize")(text).concat(
          splitCamelCaseAndNonAlphaNumeric(text),
        ),
        (a, b) => a === b,
      ),
  });
  minisearch.addAll(deduplicateArray(items, (a, b) => a.id === b.id));
  return minisearch;
}
