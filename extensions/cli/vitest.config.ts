import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["./vitest.global-dir-setup.ts", "./vitest.setup.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/*.e2e.*", "**/e2e/**"],
    coverage: {
      reporter: ["text", "json", "html"],
      exclude: [
        "node_modules/",
        "dist/",
        "**/*.test.ts",
        "**/*.spec.ts",
        "**/test-helpers/**",
        "**/types/**",
        "**/__mocks__/**",
      ],
    },
    testTimeout: 30000,
    hookTimeout: 30000,
    // @nextcli/llm-info reads the tests' pinned catalog
    // (packages/llm-info/test/catalog.ts), so the weekly models.dev sync
    // changes no test result
    alias: [
      {
        find: /^(?:\.|@nextcli\/llm-info\/dist)\/generated\/catalog\.js$/,
        replacement: path.resolve(
          __dirname,
          "../../packages/llm-info/test/catalog.ts",
        ),
      },
    ],
  },
  resolve: {
    alias: {
      src: path.resolve(__dirname, "src"),
    },
    extensions: [".js", ".ts", ".tsx", ".json"],
  },
});
