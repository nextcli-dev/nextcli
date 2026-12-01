import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

// What reads the live models.dev snapshot rather than the tests' pinned
// copy: the golden test, which the Sync models workflow updates
// (MAINTAINING.md, "Model catalog"), and the live tests. Live tests call real
// APIs with your keys: run them by hand with LIVE_TESTS=1 (see each file's
// header), never in CI.
const LIVE_TESTS = "src/**/*.live.test.{ts,tsx}";
const LIVE_CATALOG_TESTS = [
  "src/test/catalogGolden.test.ts",
  ...(process.env.LIVE_TESTS ? [LIVE_TESTS] : []),
];

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    testTimeout: 10000,
    // Each project sets its own include: extends merges arrays
    projects: [
      {
        extends: true,
        test: {
          name: "openai-adapters",
          include: ["src/**/*.test.{ts,tsx}", "src/**/*.vitest.{ts,tsx}"],
          exclude: [
            ...configDefaults.exclude,
            ...LIVE_CATALOG_TESTS,
            LIVE_TESTS,
          ],
          alias: [
            {
              // @nextcli/llm-info reads the tests' pinned catalog, so the
              // weekly models.dev sync changes no test result
              find: /^(?:\.|@nextcli\/llm-info\/dist)\/generated\/catalog\.js$/,
              replacement: path.join(__dirname, "../llm-info/test/catalog.ts"),
            },
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "live-catalog",
          include: LIVE_CATALOG_TESTS,
        },
      },
    ],
  },
  resolve: {
    alias: {
      "(.+)\\.js": "$1",
    },
  },
});
