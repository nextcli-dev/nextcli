import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { SqliteDatabase } from "@nextcli/context/sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { JsonFile } from "./jsonFile.js";
import { setConfigFilePermissions } from "./paths.js";
import { salvageGlobalContext } from "./sharedConfig.js";

async function loadCleanup() {
  vi.resetModules();
  return import("./legacyCleanup.js");
}

const dirs: string[] = [];

/** A home whose index folder is returned, with a leftover docs.sqlite */
function legacyHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
  dirs.push(home);
  process.env.CONTINUE_GLOBAL_DIR = home;
  const index = path.join(home, "index");
  fs.mkdirSync(index);
  fs.writeFileSync(path.join(index, "docs.sqlite"), "old");
  return index;
}

/** index.sqlite in WAL mode, as the indexer keeps it, with one embeddings
 * row in each table and an FTS row the cleanup must keep */
async function writeLegacyIndex(index: string): Promise<string> {
  const file = path.join(index, "index.sqlite");
  const db = await SqliteDatabase.open(file);
  await db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE tag_catalog (artifactId TEXT);
    CREATE TABLE global_cache (artifactId TEXT);
    CREATE TABLE lance_db_cache (vector TEXT, contents TEXT, path TEXT);
    INSERT INTO lance_db_cache VALUES ('[0.1]', 'a', '/a.ts');`);
  for (const table of ["tag_catalog", "global_cache"]) {
    for (const artifactId of ["vectordb::model", "chunks"]) {
      await db.run(`INSERT INTO ${table} VALUES (?)`, artifactId);
    }
  }
  await db.close();
  return file;
}

async function rowsLeft(file: string): Promise<string[]> {
  const db = await SqliteDatabase.open(file);
  try {
    const rows = await db.all<{ artifactId: string }[]>(
      "SELECT artifactId FROM tag_catalog UNION ALL SELECT artifactId FROM global_cache",
    );
    return rows.map((row) => row.artifactId);
  } finally {
    await db.close();
  }
}

/**
 * Takes index.sqlite's write lock on another thread, as the IDE's indexer
 * would. It is released after `holdMs`, or when `release` is called.
 */
async function holdWriteLock(file: string, holdMs?: number) {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.file);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    const release = () => {
      db.exec("COMMIT");
      db.close();
      process.exit(0);
    };
    if (workerData.holdMs) setTimeout(release, workerData.holdMs);
    else parentPort.once("message", release);`,
    { eval: true, workerData: { file, holdMs }, stderr: true },
  );
  const released = new Promise<void>((resolve, reject) => {
    worker.once("exit", () => resolve());
    worker.once("error", reject);
  });
  await new Promise<void>((resolve, reject) => {
    worker.once("message", () => resolve());
    worker.once("error", reject);
  });
  return { released, release: () => worker.postMessage("release") };
}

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

  it("counts no rows in an index.sqlite without the indexer's tables", async () => {
    const index = legacyHome();
    const db = await SqliteDatabase.open(path.join(index, "index.sqlite"));
    await db.exec("CREATE TABLE other (x TEXT)");
    await db.close();
    const { findLegacyEmbeddingsData, removeLegacyEmbeddingsData } =
      await loadCleanup();
    expect(await findLegacyEmbeddingsData()).toMatchObject({
      files: [{ name: "docs.sqlite" }],
      indexRows: 0,
    });
    await removeLegacyEmbeddingsData();
    expect(await findLegacyEmbeddingsData()).toBeUndefined();
  });

  it("waits for the indexer's write lock, then deletes the rows and files", async () => {
    const index = legacyHome();
    const file = await writeLegacyIndex(index);
    const { findLegacyEmbeddingsData, removeLegacyEmbeddingsData } =
      await loadCleanup();
    // Far under the 3 s busy timeout, so a slow runner still gets the lock
    const lock = await holdWriteLock(file, 300);
    expect(await removeLegacyEmbeddingsData()).toMatchObject({ indexRows: 3 });
    await lock.released;
    expect(await findLegacyEmbeddingsData()).toBeUndefined();
    expect(await rowsLeft(file)).toEqual(["chunks", "chunks"]);
    expect(fs.existsSync(path.join(index, "docs.sqlite"))).toBe(false);
  });

  it("deletes nothing while index.sqlite stays locked", async () => {
    const index = legacyHome();
    const file = await writeLegacyIndex(index);
    const { findLegacyEmbeddingsData, removeLegacyEmbeddingsData } =
      await loadCleanup();
    const lock = await holdWriteLock(file);
    try {
      await expect(removeLegacyEmbeddingsData()).rejects.toMatchObject({
        code: "SQLITE_BUSY",
      });
    } finally {
      lock.release();
      await lock.released;
    }
    expect(fs.existsSync(path.join(index, "docs.sqlite"))).toBe(true);
    expect(await findLegacyEmbeddingsData()).toMatchObject({ indexRows: 3 });
  }, 20_000);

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
