#!/usr/bin/env node

import * as esbuild from "esbuild";
import { chmodSync, readFileSync, writeFileSync } from "fs";
import { dirname, resolve, sep } from "path";
import { fileURLToPath } from "url";

// Parse command line arguments
const args = process.argv.slice(2);
const noMinify = args.includes("--no-minify");

const __dirname = dirname(fileURLToPath(import.meta.url));

// List of packages to mark as external (ONLY native modules that cannot be bundled)
// Note: Everything else will be bundled to create a self-contained CLI
// Users should not need to install any additional dependencies
const external = [
  "fsevents", // macOS native file watcher (optional dependency)
];

// The oldest Node the CLI supports (package.json "engines", ">=22.15")
const { engines } = JSON.parse(
  readFileSync(resolve(__dirname, "package.json"), "utf8"),
);
const nodeTarget = `node${engines.node.replace(/^>=\s*/, "")}`;
if (!/^node\d+(\.\d+){0,2}$/.test(nodeTarget)) {
  throw new Error(
    `package.json engines.node is "${engines.node}"; build.mjs expects ">=<version>"`,
  );
}

console.log(`Building CLI with esbuild for ${nodeTarget}...`);

// Plugin to handle optional react-devtools-core
const optionalDevtoolsPlugin = {
  name: "optional-devtools",
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => {
      // Return path to our stub instead of marking as external
      return { path: resolve(__dirname, "stubs/react-devtools-core.js") };
    });
  },
};

try {
  const result = await esbuild.build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    platform: "node",
    target: nodeTarget,
    format: "esm",
    outfile: "dist/index.js",
    external,
    sourcemap: true,
    minify: !noMinify, // Use --no-minify flag to control minification
    metafile: true,
    plugins: [optionalDevtoolsPlugin],

    // Handle .js extensions in imports
    resolveExtensions: [".ts", ".tsx", ".js", ".jsx", ".json"],

    // Handle TypeScript paths and local packages
    alias: {
      "@nextcli/config-yaml": resolve(
        __dirname,
        "../../packages/config-yaml/dist/index.js",
      ),
      "@nextcli/openai-adapters": resolve(
        __dirname,
        "../../packages/openai-adapters/dist/index.js",
      ),
      "@nextcli/config-types": resolve(
        __dirname,
        "../../packages/config-types/dist/index.js",
      ),
      "@nextcli/fetch": resolve(
        __dirname,
        "../../packages/fetch/dist/index.js",
      ),
      "@nextcli/fetch/page": resolve(
        __dirname,
        "../../packages/fetch/dist/page.js",
      ),
      "@nextcli/llm-info": resolve(
        __dirname,
        "../../packages/llm-info/dist/index.js",
      ),
      "@continuedev/terminal-security": resolve(
        __dirname,
        "../../packages/terminal-security/dist/index.js",
      ),
      "@nextcli/ask-question": resolve(
        __dirname,
        "../../packages/ask-question/dist/index.js",
      ),
      "@nextcli/subagent": resolve(
        __dirname,
        "../../packages/subagent/dist/index.js",
      ),
      "@nextcli/chat-contracts": resolve(
        __dirname,
        "../../packages/chat-contracts/dist/index.js",
      ),
      "@nextcli/chat-contracts/saved-session": resolve(
        __dirname,
        "../../packages/chat-contracts/dist/savedSession.js",
      ),
      "@nextcli/tool-logic": resolve(
        __dirname,
        "../../packages/tool-logic/dist/index.js",
      ),
      "@nextcli/tool-logic/protected-paths": resolve(
        __dirname,
        "../../packages/tool-logic/dist/protectedPaths.js",
      ),
      "@nextcli/context": resolve(
        __dirname,
        "../../packages/context/dist/index.js",
      ),
      // An alias ignores the package's exports map, so each subpath needs one
      "@nextcli/context/sqlite": resolve(
        __dirname,
        "../../packages/context/dist/sqlite.js",
      ),
      "@nextcli/context/archive": resolve(
        __dirname,
        "../../packages/context/dist/archive/index.js",
      ),
      "@nextcli/context/history-store": resolve(
        __dirname,
        "../../packages/context/dist/historyStore/index.js",
      ),
      "@nextcli/context/sessions": resolve(
        __dirname,
        "../../packages/context/dist/sessions.js",
      ),
      "@nextcli/local-state": resolve(
        __dirname,
        "../../packages/local-state/dist/index.js",
      ),
      "@nextcli/local-state/legacy-cleanup": resolve(
        __dirname,
        "../../packages/local-state/dist/legacyCleanup.js",
      ),
      "@nextcli/snapshot": resolve(
        __dirname,
        "../../packages/snapshot/dist/index.js",
      ),
      // Page reading needs a parsed document, not jsdom (see the stub)
      jsdom: resolve(__dirname, "stubs/jsdom.js"),
      "node-domexception": resolve(
        __dirname,
        "../../shims/node-domexception/index.js",
      ),
    },

    // Add banner to create require for CommonJS packages
    banner: {
      js: `import { createRequire as __createRequire } from 'module';
const require = __createRequire(import.meta.url);`,
    },
  });

  // Write metafile for analysis
  writeFileSync("dist/meta.json", JSON.stringify(result.metafile, null, 2));

  // The alias above keeps jsdom out; a new import path to it fails the build
  const jsdomInputs = Object.keys(result.metafile.inputs).filter((input) =>
    /node_modules[\\/]jsdom[\\/]/.test(input),
  );
  if (jsdomInputs.length > 0) {
    throw new Error(
      `The CLI bundle includes jsdom (${jsdomInputs[0]}). Import it through the "jsdom" alias in build.mjs instead.`,
    );
  }

  // cn builds without IDE core; check-core-boundary.mjs (in lint) names the import
  const coreRoot = resolve(__dirname, "../../core");
  const coreInputs = Object.keys(result.metafile.inputs).filter((input) =>
    resolve(input).startsWith(coreRoot + sep),
  );
  if (coreInputs.length > 0) {
    throw new Error(
      `The CLI bundle includes IDE core (${coreInputs[0]}). Move the code it needs to packages/.`,
    );
  }

  // Create wrapper script with shebang that explicitly runs the CLI
  // Note: We must call runCli(); a plain dynamic import will not execute the CLI.
  writeFileSync(
    "dist/cn.js",
    "#!/usr/bin/env node\nimport { runCli } from './index.js';\nawait runCli();\n",
  );

  // Make the wrapper script executable
  chmodSync("dist/cn.js", 0o755);

  // Calculate bundle size
  const bundleSize = result.metafile.outputs["dist/index.js"].bytes;
  console.log(
    `✓ Build complete! Bundle size: ${(bundleSize / 1024 / 1024).toFixed(2)} MB`,
  );
} catch (error) {
  console.error("Build failed:", error);
  process.exit(1);
}
