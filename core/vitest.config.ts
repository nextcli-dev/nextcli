import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

// The one test that reads the live models.dev snapshot: the Sync models
// workflow updates its snapshot file (MAINTAINING.md, "Model catalog")
const LIVE_CATALOG_TESTS = ["llm/utils/calculateRequestCost.golden.vitest.ts"];

export default defineConfig({
  resolve: {
    alias: [
      {
        // `vitest --changed` / `vitest related` resolve the bare "diff"
        // package import against the project root, where core/diff/ is a
        // source folder, and fail with "Failed to load url core/diff".
        // Point it at the package explicitly. (__dirname, not import.meta:
        // the VS Code extension's CommonJS typecheck includes this file.)
        find: /^diff$/,
        replacement: path.join(__dirname, "node_modules/diff/libesm/index.js"),
      },
    ],
  },
  test: {
    testTransformMode: {
      web: ["/.[jt]s?$/"],
      ssr: ["/.[jt]s?$/"],
    },
    globalSetup: "./test/vitest.global-setup.ts",
    setupFiles: "./test/vitest.setup.ts",
    fileParallelism: false,
    // Each project sets its own include: extends merges arrays
    projects: [
      {
        extends: true,
        test: {
          name: "core",
          include: ["**/*.vitest.ts"],
          exclude: [...configDefaults.exclude, ...LIVE_CATALOG_TESTS],
          alias: [
            {
              // @nextcli/llm-info reads the tests' pinned catalog, so the
              // weekly models.dev sync changes no test result
              find: /^(?:\.|@nextcli\/llm-info\/dist)\/generated\/catalog\.js$/,
              replacement: path.join(
                __dirname,
                "../packages/llm-info/test/catalog.ts",
              ),
            },
          ],
        },
      },
      {
        extends: true,
        test: { name: "live-catalog", include: LIVE_CATALOG_TESTS },
      },
    ],
  },
});
