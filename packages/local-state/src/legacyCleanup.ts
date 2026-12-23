/**
 * What codebase embeddings and @docs left on disk. Both were removed in
 * 1.6.8, and nothing reads this data any more; it only saves re-embedding if
 * the user rolls back to 1.6.7 or earlier. So it is deleted only when the
 * user agrees. Confirmation stays in the host. Looking never creates
 * index.sqlite.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { SqliteDatabase } from "@nextcli/context/sqlite";

import {
  getExistingIndexSqlitePath,
  getIndexFolderPathUnchecked,
} from "./paths.js";

const LEGACY_ARTIFACT_PREFIX = "vectordb::";
// The IDE's indexer may hold index.sqlite's write lock. Wait for it as the
// indexer itself does (SqliteDb in core/indexing/refreshIndex.ts) instead of
// failing at once with SQLITE_BUSY.
const BUSY_TIMEOUT_MS = 3000;
const LEGACY_FILES = [
  "lancedb",
  "docs.sqlite",
  "docs.sqlite-wal",
  "docs.sqlite-shm",
  "docs.sqlite-journal",
];

export interface LegacyEmbeddingsData {
  files: { name: string; bytes: number }[];
  indexRows: number;
  indexBytes: number;
  totalBytes: number;
}

async function sizeOf(target: string): Promise<number> {
  const stat = await fs.lstat(target);
  if (!stat.isDirectory()) {
    return stat.size;
  }
  let total = 0;
  for (const entry of await fs.readdir(target)) {
    total += await sizeOf(path.join(target, entry));
  }
  return total;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function openExisting(): Promise<SqliteDatabase | undefined> {
  const filepath = getExistingIndexSqlitePath();
  if (!filepath) {
    return undefined;
  }
  const db = await SqliteDatabase.open(filepath);
  await db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  return db;
}

/**
 * Which of the tables that can hold legacy data exist. The indexer creates
 * tag_catalog and global_cache; an index.sqlite it never set up has neither.
 * Any other failure, such as a lock held past the timeout, is thrown.
 */
async function legacyTables(db: SqliteDatabase): Promise<Set<string>> {
  const rows = await db.all<{ name: string }[]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('lance_db_cache', 'tag_catalog', 'global_cache')",
  );
  return new Set(rows.map((row) => row.name));
}

async function countLegacyRows(db: SqliteDatabase): Promise<{
  indexRows: number;
  indexBytes: number;
}> {
  let indexRows = 0;
  let indexBytes = 0;
  const tables = await legacyTables(db);
  if (tables.has("lance_db_cache")) {
    const cache = await db.get<{ rows: number; bytes: number }>(
      "SELECT count(*) AS rows, coalesce(sum(length(vector) + length(contents) + length(path)), 0) AS bytes FROM lance_db_cache",
    );
    indexRows += cache?.rows ?? 0;
    indexBytes += cache?.bytes ?? 0;
  }
  for (const table of ["tag_catalog", "global_cache"]) {
    if (tables.has(table)) {
      const row = await db.get<{ rows: number }>(
        `SELECT count(*) AS rows FROM ${table} WHERE artifactId LIKE ?`,
        `${LEGACY_ARTIFACT_PREFIX}%`,
      );
      indexRows += row?.rows ?? 0;
    }
  }
  return { indexRows, indexBytes };
}

export async function findLegacyEmbeddingsData(): Promise<
  LegacyEmbeddingsData | undefined
> {
  const indexFolder = getIndexFolderPathUnchecked();
  const files: LegacyEmbeddingsData["files"] = [];
  for (const name of LEGACY_FILES) {
    const target = path.join(indexFolder, name);
    if (await exists(target)) {
      files.push({ name, bytes: await sizeOf(target) });
    }
  }

  let indexRows = 0;
  let indexBytes = 0;
  const db = await openExisting();
  if (db) {
    try {
      const counted = await countLegacyRows(db);
      indexRows = counted.indexRows;
      indexBytes = counted.indexBytes;
    } finally {
      await db.close();
    }
  }

  if (files.length === 0 && indexRows === 0) {
    return undefined;
  }
  const filesBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  return { files, indexRows, indexBytes, totalBytes: filesBytes + indexBytes };
}

export async function removeLegacyEmbeddingsData(): Promise<
  LegacyEmbeddingsData | undefined
> {
  const found = await findLegacyEmbeddingsData();
  if (!found) {
    return undefined;
  }
  // The rows go first, in one transaction: if index.sqlite stays locked,
  // this throws before anything is deleted, and a later run finds it all.
  if (found.indexRows > 0) {
    const db = await openExisting();
    if (db) {
      try {
        const tables = await legacyTables(db);
        await db.transaction(
          (tx) => {
            // The freed pages stay in index.sqlite and are reused by later
            // writes; VACUUM would block the extension host while it
            // rewrites the file
            tx.run("DROP TABLE IF EXISTS lance_db_cache");
            for (const table of ["tag_catalog", "global_cache"]) {
              if (tables.has(table)) {
                tx.run(
                  `DELETE FROM ${table} WHERE artifactId LIKE ?`,
                  `${LEGACY_ARTIFACT_PREFIX}%`,
                );
              }
            }
          },
          { immediate: true },
        );
      } finally {
        await db.close();
      }
    }
  }
  const indexFolder = getIndexFolderPathUnchecked();
  for (const { name } of found.files) {
    await fs.rm(path.join(indexFolder, name), { recursive: true, force: true });
  }
  return found;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
