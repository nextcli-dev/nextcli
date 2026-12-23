const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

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

function packageDir(name) {
  return path.join(__dirname, "..", "packages", name);
}

function localPackageDirs() {
  const byName = new Map();
  const root = path.join(__dirname, "../packages");
  for (const entry of fs.readdirSync(root)) {
    const manifestPath = path.join(root, entry, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    byName.set(manifest.name, entry);
    byName.set(entry, entry);
  }
  return byName;
}

function linkedPackages(manifestPath, local) {
  if (!fs.existsSync(manifestPath)) return [];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const specs = {
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
  };
  const names = [];
  for (const [name, spec] of Object.entries(specs)) {
    if (local.has(name)) names.push(local.get(name));
    if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
    const base = path.basename(
      path.resolve(path.dirname(manifestPath), spec.slice("file:".length)),
    );
    if (local.has(base)) names.push(local.get(base));
  }
  return names;
}

/** Packages a CLI build needs. core is not one of them. */
function cliPackageClosure() {
  const local = localPackageDirs();
  const needed = new Set();
  const pending = linkedPackages(
    path.join(__dirname, "../extensions/cli/package.json"),
    local,
  );
  while (pending.length) {
    const name = pending.pop();
    if (name === "core" || needed.has(name)) continue;
    needed.add(name);
    pending.push(
      ...linkedPackages(
        path.join(__dirname, "../packages", name, "package.json"),
        local,
      ),
    );
  }
  return needed;
}

/** Each package's local dependencies among `names`. Throws on a cycle. */
function dependencyGraph(names, local) {
  const graph = new Map();
  for (const name of names) {
    const deps = linkedPackages(
      path.join(packageDir(name), "package.json"),
      local,
    );
    graph.set(
      name,
      [...new Set(deps)].filter((dep) => dep !== name && names.includes(dep)),
    );
  }
  const visiting = new Set();
  const done = new Set();
  const visit = (name, trail) => {
    if (done.has(name)) return;
    if (visiting.has(name)) {
      throw new Error(
        `Packages depend on each other: ${[...trail, name].join(" -> ")}`,
      );
    }
    visiting.add(name);
    for (const dep of graph.get(name)) visit(dep, [...trail, name]);
    done.add(name);
  };
  for (const name of names) visit(name, []);
  return graph;
}

/**
 * Starts every install at once (one at a time on Windows), and builds each
 * package once its install and its local dependencies' builds are done.
 */
async function buildInDependencyOrder(graph) {
  const names = [...graph.keys()];
  const installs = new Map(
    names.map((name) => [name, install(packageDir(name), name)]),
  );
  const builds = new Map();
  const build = (name) => {
    if (!builds.has(name)) {
      const ready = [installs.get(name), ...graph.get(name).map(build)];
      builds.set(
        name,
        Promise.all(ready).then(() =>
          runCommand("npm run build", packageDir(name), `${name} (build)`),
        ),
      );
    }
    return builds.get(name);
  };
  await Promise.all(names.map(build));
}

async function main() {
  try {
    const targetIndex = process.argv.indexOf("--target");
    const target = targetIndex === -1 ? "all" : process.argv[targetIndex + 1];
    if (target !== "all" && target !== "cli") {
      throw new Error(`Unknown --target "${target}": use all or cli`);
    }
    const local = localPackageDirs();
    const names =
      target === "cli"
        ? [...cliPackageClosure()]
        : [...new Set(local.values())];
    const graph = dependencyGraph(names.sort(), local);
    console.log(
      `🚀 Building ${target === "cli" ? "CLI packages" : "packages"}: ${names.join(", ")}\n`,
    );

    await buildInDependencyOrder(graph);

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
