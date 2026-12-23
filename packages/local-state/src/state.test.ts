import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { JsonFile } from "./jsonFile.js";
import { setConfigFilePermissions } from "./paths.js";
import { salvageGlobalContext } from "./sharedConfig.js";

async function loadCleanup() {
  vi.resetModules();
  return import("./legacyCleanup.js");
}

const dirs: string[] = [];

afterEach(() => {
  delete process.env.CONTINUE_GLOBAL_DIR;
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("local state", () => {
  it("keeps an unrelated key when one host updates another", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
    dirs.push(home);
    const file = path.join(home, "globalContext.json");
    fs.writeFileSync(file, JSON.stringify({ indexingPaused: true }));
    const store = new JsonFile(() => file);
    store.update("cliSelectedModel", "gpt");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      indexingPaused: true,
      cliSelectedModel: "gpt",
    });
    expect(store.get("indexingPaused")).toBe(true);
  });

  it("rewrites a file that doesn't parse, keeping only valid security keys", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
    dirs.push(home);
    const file = path.join(home, "globalContext.json");
    fs.writeFileSync(
      file,
      '{"sharedConfig": {"allowAnonymousTelemetry": false, "disableIndexing": "yes", "disableAutocompleteInFiles": ["*.env"], "fontSize": 12}, "indexingPaused": ',
    );
    new JsonFile(() => file, salvageGlobalContext).update(
      "cliSelectedModel",
      "gpt",
    );
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      sharedConfig: {
        allowAnonymousTelemetry: false,
        disableAutocompleteInFiles: ["*.env"],
      },
      cliSelectedModel: "gpt",
    });
    vi.restoreAllMocks();
  });

  it("reads a home from CONTINUE_GLOBAL_DIR without creating a database", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
    dirs.push(home);
    process.env.CONTINUE_GLOBAL_DIR = home;
    const { findLegacyEmbeddingsData } = await loadCleanup();
    const { getContinueGlobalDir } = await import("./paths.js");
    expect(getContinueGlobalDir()).toBe(home);
    expect(await findLegacyEmbeddingsData()).toBeUndefined();
    expect(fs.existsSync(path.join(home, "index", "index.sqlite"))).toBe(false);
  });

  it("deletes a leftover index file only when removal is asked for", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
    dirs.push(home);
    process.env.CONTINUE_GLOBAL_DIR = home;
    const { findLegacyEmbeddingsData, removeLegacyEmbeddingsData } =
      await loadCleanup();
    const index = path.join(home, "index");
    fs.mkdirSync(index);
    fs.writeFileSync(path.join(index, "docs.sqlite"), "old");
    const found = await findLegacyEmbeddingsData();
    expect(found?.files.map((file) => file.name)).toEqual(["docs.sqlite"]);
    expect(fs.existsSync(path.join(index, "docs.sqlite"))).toBe(true);
    await removeLegacyEmbeddingsData();
    expect(await findLegacyEmbeddingsData()).toBeUndefined();
  });

  it("limits a config file to the owner", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
    dirs.push(home);
    const file = path.join(home, "config.yaml");
    fs.writeFileSync(file, "name: local\n");
    setConfigFilePermissions(file);
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });
});
