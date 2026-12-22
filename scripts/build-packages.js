const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const fsPromises = require("fs/promises");

const ci = process.env.CI === "true";
const npmInstallCmd = ci ? "npm ci" : "npm install";

function runCommand(command, cwd, packageName) {
  return new Promise((resolve, reject) => {
    console.log(`Starting ${packageName}: ${command}`);

    const [cmd, ...args] = command.split(" ");
    const child = spawn(cmd, args, {
      cwd,
      stdio: "pipe",
      shell: true,
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    child.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    child.on("close", (code) => {
      if (code === 0) {
        console.log(`✅ ${packageName}: ${command} completed successfully`);
        resolve({ packageName, command, stdout, stderr });
      } else {
        console.error(`❌ ${packageName}: ${command} failed with code ${code}`);
        console.error(`stderr: ${stderr}`);
        console.error(`stdout: ${stdout}`);
        reject(
          new Error(`${packageName} failed: ${command} (exit code ${code})`),
        );
      }
    });

    child.on("error", (error) => {
      console.error(`❌ ${packageName}: Failed to start ${command}:`, error);
      reject(error);
    });
  });
}

// Every install writes into the one npm cache. On Windows, two installs that
// write the same file there can fail with EBUSY (`npm ci` for ask-question
// did, in CI run 49627154714), so installs run one at a time there. Builds
// still run in parallel.
let installQueue = Promise.resolve();

// CI restores packages/*/node_modules from a cache, which `npm ci` would
// delete and install again. After `npm ci`, a stamp records the platform,
// Node ABI, manifest and lockfile it installed from; while they match, the
// package keeps its node_modules. Not on Windows: there npm links `file:`
// dependencies (openai-adapters -> llm-info) with junctions, which the cache's
// tar may not restore as links, and a copy would build against a stale package.
function installStamp(packagePath) {
  const hash = crypto.createHash("sha256");
  hash.update(
    `${process.platform} ${process.arch} ${process.versions.modules}`,
  );
  for (const file of ["package.json", "package-lock.json"]) {
    hash.update(fs.readFileSync(path.join(packagePath, file)));
  }
  return hash.digest("hex");
}

function install(packagePath, packageName) {
  const stampPath = path.join(packagePath, "node_modules", ".install-stamp");
  const stamp = ci && process.platform !== "win32" && installStamp(packagePath);
  if (
    stamp &&
    fs.existsSync(stampPath) &&
    fs.readFileSync(stampPath, "utf8") === stamp
  ) {
    console.log(`⏭️  ${packageName}: node_modules matches, skipping npm ci`);
    return Promise.resolve();
  }
  const command = async () => {
    await runCommand(npmInstallCmd, packagePath, `${packageName} (install)`);
    if (stamp) {
      fs.writeFileSync(stampPath, stamp);
    }
  };
  if (process.platform !== "win32") {
    return command();
  }
  const run = installQueue.then(command);
  installQueue = run.catch(() => {});
  return run;
}

// Helper function to build a package (install + build)
async function buildPackage(packageName, cleanNodeModules = false) {
  const packagePath = path.join(__dirname, "..", "packages", packageName);

  if (!fs.existsSync(packagePath)) {
    throw new Error(`Package directory not found: ${packagePath}`);
  }

  if (cleanNodeModules) {
    const nodeModulesPath = path.join(packagePath, "node_modules");
    if (fs.existsSync(nodeModulesPath)) {
      console.log(`🧹 Cleaning node_modules for ${packageName}`);
      await fsPromises.rm(nodeModulesPath, { recursive: true, force: true });
    }
  }

  await install(packagePath, packageName);

  return runCommand("npm run build", packagePath, `${packageName} (build)`);
}

async function buildPackagesInParallel(packages, cleanNodeModules = false) {
  const buildPromises = packages.map((pkg) =>
    buildPackage(pkg, cleanNodeModules),
  );
  return Promise.all(buildPromises);
}

async function main() {
  try {
    console.log("🚀 Starting package builds...\n");

    // Phase 1: Build foundation packages (no local dependencies)
    await buildPackagesInParallel([
      "config-types",
      "terminal-security",
      "ask-question",
      "context",
      "snapshot",
    ]);

    // Phase 2: Build packages that depend on config-types
    await buildPackagesInParallel(["fetch", "config-yaml", "llm-info"]);

    // Phase 3: Build packages that depend on other local packages
    await buildPackagesInParallel(["openai-adapters", "continue-sdk"]);

    console.log("🎉 All packages built successfully!");
  } catch (error) {
    console.error("💥 Build failed:", error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { install };
