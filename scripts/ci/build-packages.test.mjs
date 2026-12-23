import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";

process.env.CI = "true";
process.env.npm_config_audit = "false";
process.env.npm_config_fund = "false";
const { install } = createRequire(import.meta.url)("../build-packages.js");

// A package whose only dependency is a local link, so `npm ci` needs no network.
let app;
beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "build-packages-"));
  const lib = path.join(root, "lib");
  app = path.join(root, "app");
  fs.mkdirSync(lib);
  fs.mkdirSync(app);
  writeJson(path.join(lib, "package.json"), { name: "lib", version: "1.0.0" });
  const dependencies = { lib: "file:../lib" };
  writeJson(path.join(app, "package.json"), {
    name: "app",
    version: "1.0.0",
    dependencies,
  });
  writeJson(path.join(app, "package-lock.json"), {
    name: "app",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "app", version: "1.0.0", dependencies },
      "../lib": { version: "1.0.0" },
      "node_modules/lib": { resolved: "../lib", link: true },
    },
  });
});

function writeJson(file, value, indent = 2) {
  fs.writeFileSync(file, JSON.stringify(value, null, indent) + "\n");
}

// A file that only survives if `npm ci` doesn't run again.
async function installAndMark() {
  await install(app, "app");
  const marker = path.join(app, "node_modules", "marker");
  fs.writeFileSync(marker, "");
  return marker;
}

test(
  "keeps a restored node_modules whose manifest and lockfile match",
  {
    skip: process.platform === "win32" && "Windows always runs npm ci",
  },
  async () => {
    const marker = await installAndMark();
    await install(app, "app");
    assert.ok(fs.existsSync(marker));
    assert.ok(fs.existsSync(path.join(app, "node_modules", "lib")));
  },
);

for (const file of ["package.json", "package-lock.json"]) {
  test(`runs npm ci again when ${file} changes`, async () => {
    const marker = await installAndMark();
    const target = path.join(app, file);
    writeJson(target, JSON.parse(fs.readFileSync(target, "utf8")), 4);
    await install(app, "app");
    assert.ok(!fs.existsSync(marker));
    assert.ok(fs.existsSync(path.join(app, "node_modules", "lib")));
  });
}

test("runs npm ci again under another Node ABI", async (t) => {
  const marker = await installAndMark();
  const modules = Object.getOwnPropertyDescriptor(process.versions, "modules");
  Object.defineProperty(process.versions, "modules", { value: "0" });
  t.after(() => Object.defineProperty(process.versions, "modules", modules));
  await install(app, "app");
  assert.ok(!fs.existsSync(marker));
});

test("runs npm ci when node_modules came without a stamp", async () => {
  fs.mkdirSync(path.join(app, "node_modules"));
  const marker = path.join(app, "node_modules", "marker");
  fs.writeFileSync(marker, "");
  await install(app, "app");
  assert.ok(!fs.existsSync(marker));
  assert.ok(fs.existsSync(path.join(app, "node_modules", "lib")));
});
