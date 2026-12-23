// Run with node (npm run lint). No hashbang: with CRLF line endings (a
// Windows checkout) vitest can't strip it when a test imports this.
// Fails when the CLI, or a package it links, depends on IDE core: an import,
// a vi.mock or fixture path into core/, or a file: dependency on it. Module
// specifiers are read from the TypeScript AST. Only the repo's core/ counts:
// review globs such as core/** and @opentelemetry/core don't. build.mjs checks
// the bundle inputs.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.resolve(CLI_ROOT, "../..");
const CORE_ROOT = path.join(REPO_ROOT, "core");

export function normalizeCoreRelative(rel) {
  let spec = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (spec.startsWith("dist/")) spec = spec.slice("dist/".length);
  spec = spec.replace(/\.d\.ts$/, ".js").replace(/\.tsx$/, ".js");
  if (spec.endsWith(".ts")) spec = spec.slice(0, -3) + ".js";
  if (spec === "index.js" || spec === "index") return "index";
  return spec;
}

/**
 * @param {string} specifier
 * @param {string} fromFile
 * @returns {string | null}
 */
export function coreTarget(specifier, fromFile) {
  if (specifier === "core" || specifier === "@continuedev/core") return "index";
  if (specifier.startsWith("core/")) {
    return normalizeCoreRelative(specifier.slice("core/".length));
  }
  if (specifier.startsWith("@continuedev/core/")) {
    return normalizeCoreRelative(specifier.slice("@continuedev/core/".length));
  }
  if (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("file:")
  ) {
    const abs = path.resolve(path.dirname(fromFile), specifier);
    return targetInsideCore(abs);
  }
  return null;
}

function targetInsideCore(abs) {
  const rel = path.relative(CORE_ROOT, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return normalizeCoreRelative(rel);
}

/**
 * A string that is not a module specifier still counts when it is a real path
 * into this repo's core directory (a fixture or a vi.mock path). Bare review
 * paths such as core/** do not resolve there.
 * @param {string} text
 * @param {string} fromFile
 */
export function fixtureTarget(text, fromFile) {
  if (!text.includes("core") || /[\s*?]/.test(text)) return null;
  const abs = path.resolve(path.dirname(fromFile), text);
  return targetInsideCore(abs);
}

function scriptKind(fileName) {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".ts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function isMockCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const expr = node.expression;
  if (!ts.isPropertyAccessExpression(expr)) return false;
  if (expr.name.text !== "mock" && expr.name.text !== "doMock") return false;
  return (
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === "vi" || expr.expression.text === "jest")
  );
}

function isRequireCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "require"
  );
}

function isModuleSpecifier(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (
    (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
    parent.moduleSpecifier === node
  ) {
    return true;
  }
  if (
    ts.isCallExpression(parent) &&
    parent.expression.kind === ts.SyntaxKind.ImportKeyword &&
    parent.arguments[0] === node
  ) {
    return true;
  }
  return ts.isImportTypeNode(parent) || ts.isLiteralTypeNode(parent);
}

/** The string argument of a static or dynamic import, vi.mock or require. */
function specifierOf(node) {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier &&
    ts.isStringLiteral(node.moduleSpecifier)
  ) {
    return node.moduleSpecifier.text;
  }
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      isMockCall(node) ||
      isRequireCall(node)) &&
    node.arguments[0] &&
    ts.isStringLiteral(node.arguments[0])
  ) {
    return node.arguments[0].text;
  }
  if (
    ts.isImportTypeNode(node) &&
    ts.isLiteralTypeNode(node.argument) &&
    ts.isStringLiteral(node.argument.literal)
  ) {
    return node.argument.literal.text;
  }
  return null;
}

/**
 * @param {string} text
 * @param {string} fileName
 * @returns {Set<string>} the core modules the source reaches
 */
export function targetsInSource(text, fileName) {
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(fileName),
  );
  /** @type {Set<string>} */
  const found = new Set();
  const add = (target) => {
    if (target) found.add(target);
  };
  const visit = (node) => {
    const specifier = specifierOf(node);
    if (specifier !== null) add(coreTarget(specifier, fileName));
    else if (
      ts.isStringLiteral(node) &&
      !isModuleSpecifier(node) &&
      !(isMockCall(node.parent) || isRequireCall(node.parent))
    ) {
      add(fixtureTarget(node.text, fileName));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function walk(dir, acc) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      acc.push(full);
    }
  }
}

function fileDeps(packageJsonPath) {
  const json = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  const specs = {
    ...json.dependencies,
    ...json.devDependencies,
    ...json.optionalDependencies,
  };
  /** @type {string[]} */
  const dirs = [];
  for (const spec of Object.values(specs)) {
    if (typeof spec === "string" && spec.startsWith("file:")) {
      dirs.push(
        path.resolve(path.dirname(packageJsonPath), spec.slice("file:".length)),
      );
    }
  }
  return { specs, dirs };
}

/** @returns {string[]} "file -> target" for each dependency of a manifest on core */
function manifestDependencies(packageJsonPath) {
  const file = path.relative(REPO_ROOT, packageJsonPath);
  const found = [];
  for (const [name, spec] of Object.entries(fileDeps(packageJsonPath).specs)) {
    const isCoreName = name === "core" || name === "@continuedev/core";
    // npm also takes a bare relative path or link: as a local dependency
    const local =
      typeof spec === "string" ? spec.replace(/^(file|link):/, "") : "";
    const isCoreFile =
      /^[./]/.test(local) &&
      targetInsideCore(path.resolve(path.dirname(packageJsonPath), local)) !==
        null;
    if (isCoreName || isCoreFile) found.push(`${file} -> package ${name}`);
  }
  return found;
}

/** The CLI and every package it reaches through file: links, core excluded. */
function reachablePackageDirs() {
  const queue = [CLI_ROOT];
  const seen = new Set();
  while (queue.length) {
    const dir = queue.pop();
    if (seen.has(dir)) continue;
    seen.add(dir);
    const manifest = path.join(dir, "package.json");
    if (!fs.existsSync(manifest)) continue;
    for (const next of fileDeps(manifest).dirs) {
      if (next !== CORE_ROOT) queue.push(next);
    }
  }
  return [...seen].filter((dir) =>
    fs.existsSync(path.join(dir, "package.json")),
  );
}

/**
 * @returns {{ packages: string[], files: number, dependencies: string[] }}
 * the linked packages and source files read, and what reaches core
 */
export function findCoreDependencies() {
  const dependencies = [];
  const files = [];
  const packages = [];
  for (const dir of reachablePackageDirs()) {
    walk(path.join(dir, "src"), files);
    if (dir !== CLI_ROOT) {
      walk(path.join(dir, "test"), files);
      packages.push(path.relative(REPO_ROOT, dir).replace(/\\/g, "/"));
    }
    dependencies.push(...manifestDependencies(path.join(dir, "package.json")));
  }
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file);
    for (const target of targetsInSource(fs.readFileSync(file, "utf8"), file)) {
      dependencies.push(`${rel} -> ${target}`);
    }
  }
  return {
    packages: packages.sort(),
    files: files.length,
    dependencies: dependencies.sort(),
  };
}

function main() {
  const { packages, files, dependencies } = findCoreDependencies();
  if (dependencies.length) {
    console.error("The CLI must not depend on IDE core:");
    for (const dependency of dependencies) console.error(`  ${dependency}`);
    process.exit(1);
  }
  console.log(
    `No core dependencies in ${files} source files of the CLI and ${packages.length} linked packages`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
