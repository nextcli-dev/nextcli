#!/usr/bin/env node
// Regenerates packages/llm-info/src/generated/catalog.ts from the models.dev
// catalog (https://models.dev/api.json): limits, reasoning efforts, image
// input, fast mode and prices, per provider. Only fields NextCLI reads are
// written; add one in the same change as the code that reads it.
//
//   npm run sync-models                 # download the catalog
//   npm run sync-models -- api.json     # use a saved copy
//   npm run pin-test-catalog            # copy it to the tests' pinned catalog
//   node scripts/sync-models.mjs --supplement-overlap
//                                       # supplement.ts entries it now lists
//
// Tests don't read this snapshot: they read a pinned copy
// (packages/llm-info/test/catalog.ts) that only --pin-tests rewrites, so a
// sync changes no test result. The golden tests are the exception: they read
// this snapshot, and the workflow updates them.
//
// The Sync models workflow (.github/workflows/sync-models.yml) runs it every
// Monday. When a model changed, the workflow updates the golden tests with
// vitest -u and opens or updates a pull request that lists what changed.
// MAINTAINING.md ("Model catalog") has the reviewer checklist. Run it by hand
// to pick up a change sooner, then review the same things. The snapshot is
// checked in, so nothing downloads it at runtime or in CI.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SOURCE_URL = "https://models.dev/api.json";
const LLM_INFO = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packages",
  "llm-info",
);
const OUTPUT = join(LLM_INFO, "src", "generated", "catalog.ts");
// The catalog the tests read, in the same format
const PINNED = join(LLM_INFO, "test", "catalog.ts");
const SUPPLEMENT = join(LLM_INFO, "src", "supplement.ts");

// models.dev provider ids kept in the snapshot. The NextCLI provider names
// that use them are in packages/llm-info/src/catalog.ts (CATALOG_PROVIDERS).
const PROVIDERS = [
  // Pay-as-you-go prices; the token and coding plan catalogs list $0
  "alibaba",
  "alibaba-cn",
  "amazon-bedrock",
  "anthropic",
  "azure",
  "cerebras",
  "cohere",
  "deepinfra",
  "deepseek",
  "fireworks-ai",
  "google",
  "google-vertex",
  "groq",
  "inception",
  "minimax",
  "mistral",
  "moonshotai",
  "nebius",
  "novita-ai",
  "nvidia",
  "openai",
  "openrouter",
  "ovhcloud",
  "sambanova",
  "scaleway",
  "togetherai",
  "xai",
  "zai",
];

async function loadCatalog(path) {
  if (path) {
    return JSON.parse(readFileSync(path, "utf8"));
  }
  const response = await fetch(SOURCE_URL, {
    headers: { "User-Agent": "nextcli-sync-models" },
  });
  if (!response.ok) {
    throw new Error(`${SOURCE_URL} returned ${response.status}`);
  }
  return response.json();
}

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

function trimCost(cost) {
  if (!cost || !isNumber(cost.input) || !isNumber(cost.output)) {
    return undefined;
  }
  const rates = { input: cost.input, output: cost.output };
  if (isNumber(cost.cache_read)) rates.cacheRead = cost.cache_read;
  if (isNumber(cost.cache_write)) rates.cacheWrite = cost.cache_write;
  return rates;
}

function trimModel(model) {
  const out = {};
  const limit = model.limit ?? {};
  // Some entries give 0 for an unknown limit
  if (isNumber(limit.context) && limit.context > 0) out.context = limit.context;
  if (isNumber(limit.input) && limit.input > 0) out.input = limit.input;
  if (model.reasoning) out.reasoning = true;
  for (const option of model.reasoning_options ?? []) {
    if (option.type === "effort" && Array.isArray(option.values)) {
      out.efforts = option.values;
    }
  }
  const inputs = model.modalities?.input ?? [];
  if (inputs.includes("image")) out.images = true;
  // Only a "no" is kept: most models take tools, and an absent flag must
  // not read as one
  if (model.tool_call === false) out.tools = false;
  // The request fields that turn fast mode on are the API rules' business
  // (modelControls.ts); the catalog says whether there is one, and its price
  const fast = model.experimental?.modes?.fast;
  if (fast?.provider) {
    const fastCost = trimCost(fast.cost);
    out.fast = fastCost ? { cost: fastCost } : {};
  }
  const cost = trimCost(model.cost);
  if (cost) {
    const tiers = (model.cost.tiers ?? [])
      .filter(
        (tier) => tier?.tier?.type === "context" && isNumber(tier.tier.size),
      )
      .map((tier) => ({ above: tier.tier.size, ...trimCost(tier) }))
      .filter((tier) => isNumber(tier.input));
    if (tiers.length > 0) cost.tiers = tiers;
    out.cost = cost;
  }
  if (model.status === "deprecated") out.deprecated = true;
  return out;
}

/** Chat models only: image, audio, video and embedding models are left out */
function isChatModel(model) {
  const outputs = model.modalities?.output ?? ["text"];
  return outputs.includes("text") && !/embed/i.test(model.id ?? "");
}

function render(catalog, syncedAt) {
  const lines = [
    "// Generated by scripts/sync-models.mjs (npm run sync-models). Do not edit",
    `// by hand. Source: ${SOURCE_URL}, read ${syncedAt}.`,
    'import type { CatalogModel } from "../catalogTypes.js";',
    "",
    `export const CATALOG_SYNCED_AT = "${syncedAt}";`,
    "",
    "export const CATALOG: Record<string, Record<string, CatalogModel>> = {",
  ];
  for (const provider of Object.keys(catalog).sort()) {
    lines.push(`  ${JSON.stringify(provider)}: {`);
    const models = catalog[provider];
    for (const id of Object.keys(models).sort()) {
      lines.push(`    ${JSON.stringify(id)}: ${JSON.stringify(models[id])},`);
    }
    lines.push("  },");
  }
  lines.push("};", "");
  return lines.join("\n");
}

/** The models of a generated catalog.ts, as {provider: {id: model}}. */
export function parseCatalog(text) {
  const catalog = {};
  let provider;
  for (const line of text.split("\n")) {
    const providerMatch = line.match(/^ {2}("[^"]+"): \{$/);
    if (providerMatch) {
      provider = JSON.parse(providerMatch[1]);
      catalog[provider] = {};
      continue;
    }
    const modelMatch = line.match(/^ {4}("(?:[^"\\]|\\.)*"): (\{.*\}),$/);
    if (modelMatch && provider) {
      catalog[provider][JSON.parse(modelMatch[1])] = JSON.parse(modelMatch[2]);
    }
  }
  return catalog;
}

/** A model's fields as dotted paths: {"cost.input": 3, "efforts": [...]}. */
function flatten(value, prefix = "", out = {}) {
  for (const [key, field] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (field && typeof field === "object" && !Array.isArray(field)) {
      flatten(field, path, out);
    } else {
      out[path] = field;
    }
  }
  return out;
}

/**
 * What changed between two catalogs, per provider: the model ids added and
 * removed, and each changed field (a price, a limit, the efforts) of the
 * models in both. Providers with no change are left out.
 */
export function diffCatalogs(before, after) {
  const providers = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ].sort();
  const diff = [];
  for (const provider of providers) {
    const old = before[provider] ?? {};
    const now = after[provider] ?? {};
    const added = Object.keys(now)
      .filter((id) => !(id in old))
      .sort();
    const removed = Object.keys(old)
      .filter((id) => !(id in now))
      .sort();
    const changed = [];
    for (const id of Object.keys(now).sort()) {
      if (!(id in old)) continue;
      const a = flatten(old[id]);
      const b = flatten(now[id]);
      const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])]
        .sort()
        .filter((path) => JSON.stringify(a[path]) !== JSON.stringify(b[path]))
        .map((path) => ({ path, before: a[path], after: b[path] }));
      if (fields.length) changed.push({ id, fields });
    }
    if (added.length || removed.length || changed.length) {
      diff.push({ provider, added, removed, changed });
    }
  }
  return diff;
}

const shown = (value) => (value === undefined ? "none" : JSON.stringify(value));

/** The diff as text: `+` added, `-` removed, `~` changed with its fields. */
export function formatDiff(diff) {
  if (diff.length === 0) return ["No model changed."];
  const lines = [];
  for (const { provider, added, removed, changed } of diff) {
    lines.push(
      `${provider}: ${added.length} added, ${removed.length} removed, ${changed.length} changed`,
    );
    for (const id of added) lines.push(`  + ${id}`);
    for (const id of removed) lines.push(`  - ${id}`);
    for (const { id, fields } of changed) {
      const what = fields.map(
        ({ path, before, after }) =>
          `${path} ${shown(before)} -> ${shown(after)}`,
      );
      lines.push(`  ~ ${id}: ${what.join(", ")}`);
    }
  }
  return lines;
}

/**
 * The tests' pinned copy of a generated catalog.ts: the same models, with a
 * header that says so and the type import from test/.
 */
export function pinnedCatalogText(text) {
  const date = text.match(/^export const CATALOG_SYNCED_AT = "(.*)";$/m)?.[1];
  const body = text.slice(text.indexOf("\nexport const CATALOG_SYNCED_AT"));
  return [
    `// The catalog the tests read: a copy of src/generated/catalog.ts as synced`,
    `// on ${date}, so a weekly sync changes no test result. Do not edit by hand;`,
    "// refresh it with npm run pin-test-catalog when a test needs newer data,",
    "// and update the tests that pin the old values in the same change.",
    'import type { CatalogModel } from "../src/catalogTypes.js";',
    body,
  ].join("\n");
}

/** Case and dots ignored, as findCatalogModel matches ids */
const normalizeId = (id) => id.toLowerCase().replace(/\./g, "-");

/**
 * The supplement's entries the catalog lists too, as "provider/id". The
 * catalog wins for those (findCatalogModel), so each one is dead weight or
 * holds a checked value to move to catalogOverrides.ts. Ids match as
 * findModelsDevModel matches them: exact, case and dots ignored, or without
 * a vendor prefix.
 */
export function supplementOverlap(catalog, supplement) {
  const overlap = [];
  for (const [provider, models] of Object.entries(supplement)) {
    const listed = new Set(
      Object.keys(catalog[provider] ?? {}).map(normalizeId),
    );
    for (const id of Object.keys(models)) {
      const candidates = [normalizeId(id)];
      const slash = id.lastIndexOf("/");
      if (provider !== "openrouter" && slash !== -1) {
        candidates.push(normalizeId(id.slice(slash + 1)));
      }
      if (candidates.some((candidate) => listed.has(candidate))) {
        overlap.push(`${provider}/${id}`);
      }
    }
  }
  return overlap.sort();
}

async function main() {
  const mode = process.argv[2];
  if (mode === "--pin-tests") {
    mkdirSync(dirname(PINNED), { recursive: true });
    writeFileSync(PINNED, pinnedCatalogText(readFileSync(OUTPUT, "utf8")));
    console.log(`Copied ${OUTPUT} to ${PINNED}`);
    return;
  }
  if (mode === "--supplement-overlap") {
    // Node 22.18 and later strip supplement.ts's types on import
    const { SUPPLEMENT: supplement } = await import(
      pathToFileURL(SUPPLEMENT).href
    );
    const catalog = parseCatalog(readFileSync(OUTPUT, "utf8"));
    for (const id of supplementOverlap(catalog, supplement)) console.log(id);
    return;
  }
  const source = await loadCatalog(mode);
  const catalog = {};
  for (const id of PROVIDERS) {
    const provider = source[id];
    if (!provider?.models) {
      throw new Error(`models.dev has no provider "${id}". Update PROVIDERS.`);
    }
    catalog[id] = {};
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (isChatModel({ ...model, id: modelId })) {
        catalog[id][modelId] = trimModel(model);
      }
    }
  }
  const total = Object.values(catalog).reduce(
    (sum, models) => sum + Object.keys(models).length,
    0,
  );
  if (total < 500) {
    throw new Error(
      `Found only ${total} models. The catalog format may have changed.`,
    );
  }

  // What a sync changes in requests and prices shows in the golden tests
  // (catalogGolden.test.ts, calculateRequestCost.golden.vitest.ts).
  const syncedAt = new Date().toISOString().slice(0, 10);
  const previous = existsSync(OUTPUT)
    ? parseCatalog(readFileSync(OUTPUT, "utf8"))
    : {};
  // The catalog goes through JSON, as it does when written and read back
  const next = JSON.parse(JSON.stringify(catalog));
  for (const line of formatDiff(diffCatalogs(previous, next))) {
    console.log(line);
  }
  const text = render(catalog, syncedAt);
  writeFileSync(OUTPUT, text);
  console.log(
    `Wrote ${total} models from ${PROVIDERS.length} providers (${Math.round(text.length / 1024)} KB) to ${OUTPUT}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
