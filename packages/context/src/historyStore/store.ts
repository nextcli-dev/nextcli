import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseJournalLines,
  type JournalLine,
  type ParsedJournalLine,
  type StoredItem,
} from "../archive/journal.js";
import { readJournalHead } from "../archive/sync.js";
import {
  candidateText,
  findWord,
  indexWords,
  likePatterns,
  searchWord,
  type SearchWord,
} from "./words.js";
import {
  SqliteDatabase,
  sqliteHasFts5,
  type SqliteTransaction,
} from "../sqlite.js";

/** Where an item stands in its session: in it, undone, or compacted away */
export type HistoryState = "live" | "cut" | "folded";

export interface HistoryHit {
  sessionId: string;
  /** The item's position in its transcript: pass it to read() */
  ord: number;
  role: string;
  tool?: string;
  state: HistoryState;
  ts: number;
  snippet: string;
  /**
   * A partial match: the query's words this item lacks. Unset when it has
   * every word.
   */
  missing?: string[];
}

export interface HistorySearchResult {
  hits: HistoryHit[];
  /**
   * Searched without FTS5 (Node 22.15): candidates are found by scanning the
   * index's words instead of the full-text index, and items are not ranked
   * by bm25. Words match the same way, and the order is the same apart from
   * that: items with every word first, then by how many, then newest first.
   */
  basic: boolean;
  /** Transcripts not indexed yet: the search ran out of time, or was busy */
  pending: number;
}

/** Positions `from` to `to`, both included */
export interface HistoryRange {
  from: number;
  to: number;
}

export interface HistoryReadItem {
  ord: number;
  state: HistoryState;
  ts: number;
  text: string;
  /**
   * Positions are the order items were written in. A checkpoint is written
   * after the messages it keeps verbatim, yet comes before them in the
   * conversation: those messages' positions.
   */
  before?: HistoryRange;
}

export interface HistoryReadResult {
  items: HistoryReadItem[];
  /** The transcript isn't indexed to its end yet (busy, or out of time) */
  pending: boolean;
  /**
   * The read stopped at its size limit before `to`: the first position it
   * didn't return, to read from next
   */
  next?: number;
}

export interface HistoryOutlineItem {
  ord: number;
  /** A user message, or a compaction summary */
  kind: "user" | "summary";
  state: HistoryState;
  ts: number;
  /** The start of its redacted text, on one line */
  text: string;
  /** As on a read item: the positions it comes before, though written later */
  before?: HistoryRange;
}

export interface HistoryOutline {
  items: HistoryOutlineItem[];
  /** The transcript isn't indexed to its end yet (busy, or out of time) */
  pending: boolean;
  /** More items than one outline shows: the position to list from next */
  next?: number;
}

export interface HistoryStoreOptions {
  /**
   * The index database; keep it outside the sessions folder. Without FTS5
   * the index is `<name>-basic.sqlite` next to it: the two modes keep text in
   * different tables, so cn and VS Code on Node builds that differ each keep
   * their own instead of sharing offsets over tables only one of them fills.
   */
  dbPath: string;
  /** The folder holding the `<id>.jsonl` transcripts */
  sessionsDir: string;
  /** Applied to every text before it is indexed or read back */
  redact: (text: string) => string;
  /** Word search with FTS5; off by default where node:sqlite lacks it */
  fts?: boolean;
}

const CHUNK_CHARS = 8_000;
// A chunk's rowid is its item's id * MAX_CHUNKS + its index, so an item's
// chunks are one rowid range. A summary set on an existing item (VS Code's
// compaction) takes the chunks from SUMMARY_CHUNK on
const MAX_CHUNKS = 1_000;
const SUMMARY_CHUNK = 900;
const BATCH_BYTES = 1_000_000;
const SYNC_BUDGET_MS = 300;
const READ_MAX_ITEMS = 40;
/**
 * The layout of the index. An index of an older version is dropped and built
 * again from the transcripts: it is a cache of them. One of a newer version
 * is left alone and the open fails, so two host versions don't keep dropping
 * each other's index.
 */
const SCHEMA_VERSION = 3;
const OUTLINE_MAX_ITEMS = 100;
const OUTLINE_TEXT_CHARS = 160;
const READ_MAX_CHARS = 80_000;

class SyncRace extends Error {}

const isBusy = (e: unknown) => (e as { code?: string }).code === "SQLITE_BUSY";

/**
 * Whether `work` got to the end: false when it says it didn't, or when the
 * database was busy. Either way the session counts as pending.
 */
async function finished(work: () => Promise<boolean>): Promise<boolean> {
  try {
    return await work();
  } catch (e) {
    if (!isBusy(e)) {
      throw e;
    }
    return false;
  }
}

/**
 * Common English words a search skips: they are in nearly every item, so
 * requiring them hides real matches and counting them ranks noise. Negations
 * stay, since they matter in error messages.
 */
const STOP_WORDS = new Set(
  (
    "a an and are as at be been but by can could did do does for from had has " +
    "have how i if in into is it its me my of on or our so than that the their " +
    "them then there these they this those to us was we were what when where " +
    "which who why will with would you your"
  ).split(" "),
);
const MAX_TERMS = 16;

/**
 * The words of a query a search looks for. `terms` are what a full hit holds;
 * `counted`, the terms of 3 or more characters, are what makes an item a
 * partial hit and ranks it. A query of stop words only keeps them all and
 * has no partial hits.
 */
function searchTerms(text: string): { terms: string[]; counted: string[] } {
  const seen = new Set<string>();
  const all: string[] = [];
  for (const raw of text.split(/\s+/)) {
    // Phrases aren't supported: a quoted phrase is its words
    const term = raw.replace(/^["']+|["']+$/g, "");
    const key = term.toLowerCase();
    // Punctuation alone has no word to look for
    if (term && !seen.has(key) && searchWord(term)) {
      seen.add(key);
      all.push(term);
    }
  }
  // The cap applies after stop words go, so they don't push real words out
  const meaningful = all
    .filter((t) => !STOP_WORDS.has(t.toLowerCase()))
    .slice(0, MAX_TERMS);
  return meaningful.length
    ? { terms: meaningful, counted: meaningful.filter((t) => t.length >= 3) }
    : { terms: all.slice(0, MAX_TERMS), counted: [] };
}

const quoteTerm = (term: string) => `"${term.replace(/"/g, '""')}"`;

/** Redacted texts of a batch's lines by byte offset, made before the lock */
type BatchTexts = Map<number, { text: string; summary?: string }>;

/** An item as plain text: what was said, done and returned */
export function itemText(item: StoredItem): string {
  const parts = [item.content, item.reasoning ?? ""];
  for (const call of item.toolCalls ?? []) {
    parts.push(`${call.name ?? "tool"}(${call.args ?? ""})`, call.output ?? "");
  }
  for (const context of item.context ?? []) {
    parts.push(context.content);
  }
  return parts.filter(Boolean).join("\n");
}

/**
 * One form of a workspace, whichever host recorded it, so a folder's sessions
 * match: cn records a path (process.cwd()), VS Code a file:// URI,
 * percent-encoded. Symlinks are resolved, and case is folded where file
 * systems ignore it by default (macOS, Windows). Another kind of URI (a
 * remote workspace) is kept as it is.
 */
export function workspaceKey(workspace: string): string {
  let dir = workspace;
  if (/^file:/i.test(dir)) {
    try {
      dir = fileURLToPath(dir);
    } catch {
      return workspace;
    }
  } else if (/^[a-z][\w+.-]*:\/\//i.test(dir)) {
    return workspace;
  }
  dir = path.resolve(dir);
  try {
    dir = fs.realpathSync.native(dir);
  } catch {
    // Gone: compared as written
  }
  return process.platform === "darwin" || process.platform === "win32"
    ? dir.toLowerCase()
    : dir;
}

/** The item a line adds: a put's, or the checkpoint a fold puts in place */
function lineItem(line: JournalLine): StoredItem | undefined {
  if (line.t === "put") {
    return line.item;
  }
  return line.t === "fold" ? line.checkpoint?.item : undefined;
}

/**
 * A summary the item's text doesn't already hold: VS Code sets one on an
 * existing message, while cn's summary message is its content
 */
function extraSummary(item: StoredItem): string | undefined {
  return item.summary && item.summary !== item.content
    ? item.summary
    : undefined;
}

function readBytes(file: string, start: number, end: number): Buffer {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(end - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

interface JournalRow {
  nonce: string | null;
  inode: string;
  offset: number;
  live: string;
}

/**
 * A full-text index over the session transcripts, brought up to date when it
 * is searched. cn and VS Code windows may share it: each claims the bytes it
 * indexes with a compare-and-set on the stored offset.
 */
export class HistoryStore {
  private readonly text: string;

  private constructor(
    private readonly db: SqliteDatabase,
    private readonly options: HistoryStoreOptions,
    private readonly fts: boolean,
  ) {
    this.text = fts ? "history_fts" : "history_text";
  }

  static async open(options: HistoryStoreOptions): Promise<HistoryStore> {
    const fts = options.fts ?? sqliteHasFts5();
    const file = fts
      ? options.dbPath
      : options.dbPath.replace(/(\.sqlite)?$/, "-basic$1");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = await SqliteDatabase.open(file);
    // node:sqlite waits on the calling thread, so the wait stays short
    await db.exec("PRAGMA busy_timeout = 200");
    await db.exec("PRAGMA journal_mode = WAL");
    await db.exec("PRAGMA secure_delete = ON");
    const version =
      (await db.get<{ user_version: number }>("PRAGMA user_version"))
        ?.user_version ?? 0;
    if (version > SCHEMA_VERSION) {
      // A newer cn or VS Code uses it: dropping it would make the two drop
      // each other's index on every open
      await db.close();
      throw new Error(
        `The history index ${file} was made by a newer version of NextCLI. Update the CLI and the extension to the same version.`,
      );
    }
    if (version !== SCHEMA_VERSION) {
      await db.exec(`
        DROP TABLE IF EXISTS journals;
        DROP TABLE IF EXISTS messages;
        DROP TABLE IF EXISTS history_text;
        DROP TABLE IF EXISTS history_words;
        ${fts ? "DROP TABLE IF EXISTS history_fts;" : ""}
      `);
    }
    await db.exec(`
      CREATE TABLE IF NOT EXISTS journals (
        session_id TEXT PRIMARY KEY,
        nonce TEXT,
        inode TEXT NOT NULL,
        offset INTEGER NOT NULL,
        live TEXT NOT NULL,
        workspace TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        ord INTEGER NOT NULL,
        role TEXT NOT NULL,
        tool TEXT,
        state TEXT NOT NULL,
        h TEXT NOT NULL,
        ts INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL,
        byte_len INTEGER NOT NULL,
        summary INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS messages_session ON messages (session_id, ord);
      -- Each chunk's words as search compares them (words.ts), in both modes
      CREATE TABLE IF NOT EXISTS history_words (rowid INTEGER PRIMARY KEY, words TEXT NOT NULL);
      ${
        fts
          ? "CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(text, tokenize = 'trigram');"
          : "CREATE TABLE IF NOT EXISTS history_text (rowid INTEGER PRIMARY KEY, text TEXT NOT NULL);"
      }
    `);
    if (version !== SCHEMA_VERSION) {
      await db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    if (fts) {
      try {
        // A deleted session's terms leave FTS5's index at once, not at its
        // next segment merge
        await db.exec(
          "INSERT INTO history_fts (history_fts, rank) VALUES ('secure-delete', 1)",
        );
      } catch {
        // SQLite before 3.42, or busy: set by the next open
      }
    }
    return new HistoryStore(db, options, fts);
  }

  close(): Promise<void> {
    return this.db.close();
  }

  /**
   * Indexes what the transcripts gained since the last sync, within a time
   * budget, and forgets deleted ones. Returns how many it didn't get to.
   */
  async sync(sessionIds?: string[]): Promise<number> {
    const { sessionsDir } = this.options;
    const present = new Set(
      (fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : [])
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => f.slice(0, -".jsonl".length)),
    );
    const indexed = await this.db.all<{ session_id: string }[]>(
      "SELECT session_id FROM journals",
    );
    let pending = 0;
    for (const { session_id } of indexed) {
      if (
        !present.has(session_id) &&
        !(await finished(() => this.drop(session_id).then(() => true)))
      ) {
        pending++;
      }
    }
    const startedAt = Date.now();
    for (const sessionId of sessionIds ?? present) {
      if (!present.has(sessionId)) {
        continue;
      }
      if (!(await finished(() => this.syncJournal(sessionId, startedAt)))) {
        pending++;
      }
    }
    return pending;
  }

  private async drop(sessionId: string): Promise<void> {
    const ids = await this.db.all<{ id: number }[]>(
      "SELECT id FROM messages WHERE session_id = ?",
      sessionId,
    );
    await this.db.transaction(
      (tx) => {
        for (const { id } of ids) {
          for (const table of [this.text, "history_words"]) {
            tx.run(
              `DELETE FROM ${table} WHERE rowid >= ? AND rowid < ?`,
              id * MAX_CHUNKS,
              (id + 1) * MAX_CHUNKS,
            );
          }
        }
        tx.run("DELETE FROM messages WHERE session_id = ?", sessionId);
        tx.run("DELETE FROM journals WHERE session_id = ?", sessionId);
      },
      { immediate: true },
    );
    // secure_delete zeroes the freed pages; until a checkpoint the WAL still
    // holds the text
    try {
      await this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Busy: the next one does it
    }
  }

  private journalRow(sessionId: string): Promise<JournalRow | undefined> {
    return this.db.get<JournalRow>(
      "SELECT nonce, inode, offset, live FROM journals WHERE session_id = ?",
      sessionId,
    );
  }

  /** Whether the transcript is indexed to its end */
  private async syncJournal(
    sessionId: string,
    startedAt: number,
  ): Promise<boolean> {
    const file = path.join(this.options.sessionsDir, `${sessionId}.jsonl`);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) {
      // Deleted since the folder was listed: the next sync forgets it
      return true;
    }
    const inode = String(stat.ino);
    let row = await this.journalRow(sessionId);
    // Recreated or rewritten: index it again. Linux gives a deleted file's
    // inode to the next file, and the new one can be as long, so the head's
    // nonce is what tells them apart
    const head = row?.nonce ? readJournalHead(file)?.nonce : undefined;
    if (
      row &&
      (row.inode !== inode ||
        stat.size < row.offset ||
        (head !== undefined && head !== row.nonce))
    ) {
      await this.drop(sessionId);
      row = undefined;
    }
    while ((row?.offset ?? 0) < stat.size) {
      const offset = row?.offset ?? 0;
      if (Date.now() - startedAt > SYNC_BUDGET_MS) {
        return false;
      }
      let parsed = parseJournalLines(
        readBytes(file, offset, Math.min(stat.size, offset + BATCH_BYTES)),
        offset,
      );
      if (parsed.end === offset && offset + BATCH_BYTES < stat.size) {
        // One line longer than a batch
        parsed = parseJournalLines(readBytes(file, offset, stat.size), offset);
      }
      if (parsed.end === offset) {
        // Only a line still being written
        return true;
      }
      const recreated = parsed.lines.some(
        ({ line }) =>
          line.t === "head" && row?.nonce && line.nonce !== row.nonce,
      );
      if (recreated) {
        await this.drop(sessionId);
        return this.syncJournal(sessionId, startedAt);
      }
      const texts = this.redactBatch(parsed.lines);
      const head = parsed.lines.find(({ line }) => line.t === "head")?.line;
      const workspace =
        head?.t === "head" && head.workspace
          ? workspaceKey(head.workspace)
          : null;
      const ord = (
        await this.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM messages WHERE session_id = ?",
          sessionId,
        )
      )?.n;
      try {
        await this.db.transaction(
          (tx) =>
            this.applyBatch(tx, {
              sessionId,
              inode,
              row,
              parsed,
              from: offset,
              firstOrd: ord!,
              texts,
              workspace,
            }),
          { immediate: true },
        );
      } catch (e) {
        // Another process indexed this range first. It may have stopped
        // there (its own budget), so go on from where it got to
        if (!(e instanceof SyncRace)) {
          throw e;
        }
      }
      row = await this.journalRow(sessionId);
    }
    return true;
  }

  private redactBatch(lines: ParsedJournalLine[]): BatchTexts {
    const { redact } = this.options;
    const texts: BatchTexts = new Map();
    for (const { line, offset } of lines) {
      const item = lineItem(line);
      if (item) {
        const summary = extraSummary(item);
        texts.set(offset, {
          text: redact(itemText(item)),
          summary: summary === undefined ? undefined : redact(summary),
        });
      } else if (line.t === "summary" && line.text) {
        texts.set(offset, { text: redact(line.text) });
      }
    }
    return texts;
  }

  /** Chunks of `text` into rowids `first` up to `end` of message `id` */
  private insertChunks(
    tx: SqliteTransaction,
    id: number,
    first: number,
    end: number,
    text: string,
  ): void {
    for (let i = 0; i * CHUNK_CHARS < text.length && first + i < end; i++) {
      const rowid = id * MAX_CHUNKS + first + i;
      const chunk = text.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      tx.run(
        `INSERT INTO ${this.text} (rowid, text) VALUES (?, ?)`,
        rowid,
        chunk,
      );
      tx.run(
        "INSERT INTO history_words (rowid, words) VALUES (?, ?)",
        rowid,
        indexWords(chunk),
      );
    }
  }

  private applyBatch(
    tx: SqliteTransaction,
    batch: {
      sessionId: string;
      inode: string;
      row: JournalRow | undefined;
      parsed: { lines: ParsedJournalLine[]; end: number };
      from: number;
      firstOrd: number;
      texts: BatchTexts;
      /** The head's workspace as workspaceKey gives it */
      workspace: string | null;
    },
  ): void {
    const { sessionId, inode, row, parsed, from, firstOrd, texts } = batch;
    const claim = row
      ? tx.run(
          "UPDATE journals SET offset = ? WHERE session_id = ? AND offset = ?",
          parsed.end,
          sessionId,
          from,
        )
      : tx.run(
          "INSERT OR IGNORE INTO journals (session_id, inode, offset, live) VALUES (?, ?, ?, '[]')",
          sessionId,
          inode,
          parsed.end,
        );
    if (claim.changes === 0) {
      throw new SyncRace();
    }
    let live: number[] = row ? JSON.parse(row.live) : [];
    let nonce = row?.nonce ?? null;
    let workspace: string | null = null;
    let ord = firstOrd;
    const insertItem = (
      item: StoredItem,
      h: string,
      ts: number,
      offset: number,
      length: number,
    ): number => {
      const id = Number(
        tx.run(
          "INSERT INTO messages (session_id, ord, role, tool, state, h, ts, byte_offset, byte_len, summary) VALUES (?, ?, ?, ?, 'live', ?, ?, ?, ?, ?)",
          sessionId,
          ord++,
          item.role,
          item.toolCalls?.[0]?.name ?? null,
          h,
          ts,
          offset,
          length,
          // cn's compaction summary, or a message VS Code summarized
          item.summary ? 1 : 0,
        ).lastID,
      );
      const { text, summary } = texts.get(offset)!;
      this.insertChunks(tx, id, 0, SUMMARY_CHUNK, text);
      if (summary) {
        this.insertChunks(tx, id, SUMMARY_CHUNK, MAX_CHUNKS, summary);
      }
      return id;
    };
    const mark = (ids: number[], state: HistoryState) => {
      for (const id of ids) {
        tx.run("UPDATE messages SET state = ? WHERE id = ?", state, id);
      }
    };
    for (const { line, offset, length } of parsed.lines) {
      switch (line.t) {
        case "head":
          nonce = line.nonce;
          workspace = batch.workspace;
          break;
        case "put": {
          // A put at i replaces the live items from i on
          mark(live.slice(line.i), "cut");
          live = live.slice(0, line.i);
          live.push(insertItem(line.item, line.h, line.ts, offset, length));
          break;
        }
        case "cut":
          mark(live.slice(line.n), "cut");
          live = live.slice(0, line.n);
          break;
        case "fold":
          mark(live.slice(line.from, line.n), "folded");
          // A checkpoint takes the folded items' place; the tail stays live
          live = [
            ...live.slice(0, line.from),
            ...(line.checkpoint
              ? [
                  insertItem(
                    line.checkpoint.item,
                    line.checkpoint.h,
                    line.ts,
                    offset,
                    length,
                  ),
                ]
              : []),
            ...live.slice(line.n),
          ];
          break;
        case "summary": {
          // VS Code set or removed a summary on an existing message
          const id = live[line.i];
          if (id === undefined) {
            break;
          }
          for (const table of [this.text, "history_words"]) {
            tx.run(
              `DELETE FROM ${table} WHERE rowid >= ? AND rowid < ?`,
              id * MAX_CHUNKS + SUMMARY_CHUNK,
              (id + 1) * MAX_CHUNKS,
            );
          }
          tx.run(
            "UPDATE messages SET summary = ? WHERE id = ?",
            line.text ? 1 : 0,
            id,
          );
          const summary = texts.get(offset)?.text;
          if (summary) {
            this.insertChunks(tx, id, SUMMARY_CHUNK, MAX_CHUNKS, summary);
          }
          break;
        }
      }
    }
    tx.run(
      "UPDATE journals SET nonce = ?, live = ?, workspace = COALESCE(?, workspace) WHERE session_id = ?",
      nonce,
      JSON.stringify(live),
      workspace,
      sessionId,
    );
  }

  /**
   * Searches the transcripts of the given sessions, of some workspaces, or
   * all of them. Items with every word of the query come first; if there are
   * fewer than `limit`, items with some of its words fill the rest, ranked by
   * how many they have, each with the words it lacks. Words match whole, in
   * any chunk of an item, with an English ending allowed (words.ts); common
   * words are skipped (STOP_WORDS).
   * Undone (cut) items are left out; compacted ones are found. The same item
   * in several sessions (a fork copies its source) is one hit, the newest
   * copy.
   */
  async search(query: {
    text: string;
    sessionIds?: string[];
    /** A folder, or several (a multi-root window): a path or a URI */
    workspace?: string | string[];
    limit: number;
  }): Promise<HistorySearchResult> {
    const pending = await this.sync(query.sessionIds);
    const { terms, counted } = searchTerms(query.text);
    if (!terms.length) {
      return { hits: [], basic: !this.fts, pending };
    }
    const params: (string | number)[] = [];
    // The items searched, before any text is touched
    const scope = ["m.state != 'cut'"];
    if (query.sessionIds) {
      scope.push(
        `m.session_id IN (${query.sessionIds.map(() => "?").join(", ")})`,
      );
      params.push(...query.sessionIds);
    }
    if (query.workspace !== undefined) {
      const keys = [query.workspace].flat().map(workspaceKey);
      scope.push(
        `m.session_id IN (SELECT session_id FROM journals WHERE workspace IN (${keys.map(() => "?").join(", ")}))`,
      );
      params.push(...keys);
    }
    // Candidates: chunks that may hold any of the words. With FTS5, the text
    // every match contains finds them (trigrams match inside words, so this
    // finds more than the words); without it, or when a word has no such
    // text of 3 characters, the index's words are scanned
    const words = terms.map((term) => searchWord(term)!);
    const ranked = (counted.length ? counted : terms).map(
      (term) => words[terms.indexOf(term)],
    );
    const candidates = ranked.map(candidateText);
    const matched = this.fts && candidates.every((text) => text.length);
    const fullText = candidates
      .map((text) => `(${text.map(quoteTerm).join(" AND ")})`)
      .join(" OR ");
    let chunks: string;
    if (matched) {
      chunks = `SELECT rowid / ${MAX_CHUNKS} AS id, rowid AS chunk, bm25(history_fts) AS score
        FROM history_fts WHERE history_fts MATCH ? AND rowid / ${MAX_CHUNKS} IN scope`;
      params.push(fullText);
    } else {
      const patterns = ranked.flatMap(likePatterns);
      chunks = `SELECT w.rowid / ${MAX_CHUNKS} AS id, w.rowid AS chunk, w.rowid AS score
        FROM scope s JOIN history_words w
          ON w.rowid >= s.id * ${MAX_CHUNKS} AND w.rowid < (s.id + 1) * ${MAX_CHUNKS}
        WHERE ${patterns.map(() => "w.words LIKE ?").join(" OR ")}`;
      params.push(...patterns);
    }
    // One flag per term: whether the item holds the word, in any chunk. With
    // FTS5, MATCH first narrows to the items that may
    const flags = words.map((word, i) => {
      const patterns = likePatterns(word);
      let flag = `EXISTS (SELECT 1 FROM history_words
          WHERE rowid >= best.id * ${MAX_CHUNKS} AND rowid < (best.id + 1) * ${MAX_CHUNKS}
            AND (${patterns.map(() => "words LIKE ?").join(" OR ")}))`;
      const text = candidateText(word);
      if (this.fts && text.length) {
        params.push(text.map(quoteTerm).join(" AND "));
        flag = `(id IN (SELECT rowid / ${MAX_CHUNKS} FROM history_fts
          WHERE history_fts MATCH ? AND rowid / ${MAX_CHUNKS} IN scope) AND ${flag})`;
      }
      params.push(...patterns);
      return `${flag} AS t${i}`;
    });
    const full = terms.map((_, i) => `f.t${i}`).join(" AND ");
    // Sort keys are expressions over the materialized flags: an alias would
    // run the subqueries again, and a bare 0 would be read as a column
    const order = [`(${full}) DESC`];
    const matchedWords = counted
      .map((c) => `f.t${terms.indexOf(c)}`)
      .join(" + ");
    if (counted.length) {
      order.push(`(${matchedWords}) DESC`);
    }
    order.push(...(matched ? ["f.score"] : []), "m.ts DESC", "m.id DESC");
    const sql = `WITH scope AS MATERIALIZED (
          SELECT m.id FROM messages m WHERE ${scope.join(" AND ")}),
        chunks AS MATERIALIZED (${chunks}),
        best AS (SELECT id, MIN(score) AS score, chunk FROM chunks GROUP BY id),
        flagged AS MATERIALIZED (SELECT id, score, chunk, ${flags.join(", ")} FROM best)
      SELECT m.id, m.session_id, m.ord, m.role, m.tool, m.state, m.ts, m.h, f.chunk,
        ${terms.map((_, i) => `f.t${i}`).join(", ")}
      FROM flagged f JOIN messages m ON m.id = f.id
      WHERE ${counted.length ? `(${matchedWords}) > 0` : full}
      ORDER BY ${order.join(", ")}
      LIMIT ? OFFSET ?`;
    const page = query.limit * 4;
    // Which session's copy of an item is shown: the first, the newest
    const shown = new Map<string, string>();
    const seen = new Set<number>();
    const hits: (HistoryHit & { chunk: number })[] = [];
    for (let offset = 0; hits.length < query.limit; offset += page) {
      const rows = await this.db.all<
        ({
          id: number;
          session_id: string;
          ord: number;
          role: string;
          tool: string | null;
          state: HistoryState;
          ts: number;
          h: string;
          chunk: number;
        } & Record<string, number>)[]
      >(sql, ...params, page, offset);
      for (const row of rows) {
        const owner = shown.get(row.h);
        if (
          seen.has(row.id) ||
          (owner !== undefined && owner !== row.session_id)
        ) {
          continue;
        }
        seen.add(row.id);
        shown.set(row.h, row.session_id);
        const missing = terms.filter((_, i) => !row[`t${i}`]);
        hits.push({
          sessionId: row.session_id,
          ord: row.ord,
          role: row.role,
          tool: row.tool ?? undefined,
          state: row.state,
          ts: row.ts,
          snippet: "",
          ...(missing.length ? { missing } : {}),
          chunk: row.chunk,
        });
        if (hits.length === query.limit) {
          break;
        }
      }
      if (rows.length < page) {
        break;
      }
    }
    // Snippets only for what is returned: computing them for every
    // candidate chunk made a search with common words take seconds
    for (const hit of hits) {
      const found = words.filter((_, i) => !hit.missing?.includes(terms[i]));
      hit.snippet = await this.snippet(hit.chunk, found, words);
    }
    return {
      hits: hits.map(({ chunk: _, ...hit }) => hit),
      basic: !this.fts,
      pending,
    };
  }

  /**
   * Text around a word the item holds, marked: the earliest of the words it
   * has, else of any of them (it may hold one only in another chunk)
   */
  private async snippet(
    chunk: number,
    found: SearchWord[],
    words: SearchWord[],
  ): Promise<string> {
    // The wrapper binds a rowid past 2^31 as REAL; the cast keeps it a rowid
    const text =
      (
        await this.db.get<{ text: string }>(
          `SELECT text FROM ${this.text} WHERE rowid = CAST(? AS INTEGER)`,
          chunk,
        )
      )?.text ?? "";
    const at = findWord(text, found) ?? findWord(text, words);
    if (!at) {
      return oneLine(text.slice(0, 200));
    }
    const start = Math.max(0, at.start - 80);
    const end = Math.min(text.length, Math.max(at.end, start + 200));
    return oneLine(
      `${start ? "…" : ""}${text.slice(start, at.start)}«${text.slice(at.start, at.end)}»${text.slice(at.end, end)}${end < text.length ? "…" : ""}`,
    );
  }

  /**
   * The live items that come before live items written earlier than them,
   * by id, with those items' positions: a checkpoint and the tail it kept
   * verbatim. Every other item comes after the ones written before it.
   */
  private async writtenEarlier(
    sessionId: string,
  ): Promise<Map<number, HistoryRange>> {
    const ranges = new Map<number, HistoryRange>();
    const journal = await this.db.get<{ live: string }>(
      "SELECT live FROM journals WHERE session_id = ?",
      sessionId,
    );
    const live: number[] = journal ? JSON.parse(journal.live) : [];
    if (live.length < 2) {
      return ranges;
    }
    const ords = new Map(
      (
        await this.db.all<{ id: number; ord: number }[]>(
          "SELECT id, ord FROM messages WHERE session_id = ? AND state = 'live'",
          sessionId,
        )
      ).map((row) => [row.id, row.ord]),
    );
    // From the end, keeping the lowest position seen: an item with nothing
    // written earlier after it costs one comparison
    let lowest = Infinity;
    for (let i = live.length - 1; i >= 0; i--) {
      const ord = ords.get(live[i]);
      if (ord === undefined) {
        continue;
      }
      if (lowest < ord) {
        const after = live
          .slice(i + 1)
          .map((id) => ords.get(id))
          .filter((o): o is number => o !== undefined && o < ord);
        ranges.set(live[i], {
          from: Math.min(...after),
          to: Math.max(...after),
        });
      }
      lowest = Math.min(lowest, ord);
    }
    return ranges;
  }

  /**
   * Items `from` to `to` of a transcript, redacted, with any summary set on
   * them. Undone (cut) items are left out; compacted ones are marked. At
   * most READ_MAX_ITEMS and about READ_MAX_CHARS, with `next` set when that
   * stopped it before `to`; a first item longer than that is cut short.
   */
  async read(
    sessionId: string,
    from: number,
    to: number,
  ): Promise<HistoryReadResult> {
    let pending = (await this.sync([sessionId])) > 0;
    const rows = await this.db.all<
      {
        id: number;
        ord: number;
        state: HistoryState;
        ts: number;
        byte_offset: number;
        byte_len: number;
      }[]
    >(
      // Undone (cut) items stay out, as in search: an undo took them out of
      // the conversation, and a read would put them back in the prompt
      "SELECT id, ord, state, ts, byte_offset, byte_len FROM messages WHERE session_id = ? AND ord BETWEEN ? AND ? AND state != 'cut' ORDER BY ord LIMIT ?",
      sessionId,
      from,
      to,
      // One more, to tell whether the limit stopped the read
      READ_MAX_ITEMS + 1,
    );
    let next =
      rows.length > READ_MAX_ITEMS
        ? rows.pop()!.ord
        : (undefined as number | undefined);
    const before = await this.writtenEarlier(sessionId);
    const file = path.join(this.options.sessionsDir, `${sessionId}.jsonl`);
    const items: HistoryReadItem[] = [];
    let chars = 0;
    for (const row of rows) {
      let line: JournalLine;
      try {
        line = JSON.parse(
          readBytes(
            file,
            row.byte_offset,
            row.byte_offset + row.byte_len,
          ).toString("utf8"),
        ) as JournalLine;
      } catch {
        // The transcript is gone, or was rewritten since it was indexed
        // (deleted while the index was busy, or replaced after this sync):
        // the index no longer describes it until the next sync
        pending = true;
        break;
      }
      // A put, or a fold that carries a checkpoint
      const item = lineItem(line);
      if (!item) {
        continue;
      }
      let text = this.options.redact(`${item.role}: ${itemText(item)}`);
      const summary = (
        await this.db.all<{ text: string }[]>(
          `SELECT text FROM ${this.text} WHERE rowid >= ? AND rowid < ? ORDER BY rowid`,
          row.id * MAX_CHUNKS + SUMMARY_CHUNK,
          (row.id + 1) * MAX_CHUNKS,
        )
      )
        .map((c) => c.text)
        .join("");
      if (summary) {
        text += `\nSummary of the conversation up to here: ${summary}`;
      }
      if (chars + text.length > READ_MAX_CHARS) {
        if (items.length) {
          next = row.ord;
          break;
        }
        const more = text.length - READ_MAX_CHARS;
        text = `${text.slice(0, READ_MAX_CHARS)}\n… ${more} more characters not shown`;
      }
      chars += text.length;
      const range = before.get(row.id);
      items.push({
        ord: row.ord,
        state: row.state,
        ts: row.ts,
        text,
        ...(range ? { before: range } : {}),
      });
    }
    return { items, pending, ...(next === undefined ? {} : { next }) };
  }

  /**
   * The user's messages and the compaction summaries of a transcript, from
   * position `from`, each with the start of its text: a map of a long
   * session, to find the part to read. Taken from the index, redacted.
   * Undone (cut) items are left out; compacted ones are marked.
   */
  async outline(sessionId: string, from = 0): Promise<HistoryOutline> {
    const pending = (await this.sync([sessionId])) > 0;
    const rows = await this.db.all<
      {
        id: number;
        ord: number;
        role: string;
        state: HistoryState;
        ts: number;
        summary: number;
        head: string | null;
        extra: string | null;
      }[]
    >(
      `SELECT m.id, m.ord, m.role, m.state, m.ts, m.summary,
        (SELECT substr(text, 1, 400) FROM ${this.text}
          WHERE rowid = m.id * ${MAX_CHUNKS}) AS head,
        (SELECT substr(text, 1, 400) FROM ${this.text}
          WHERE rowid = m.id * ${MAX_CHUNKS} + ${SUMMARY_CHUNK}) AS extra
      FROM messages m
      WHERE m.session_id = ? AND m.ord >= ? AND m.state != 'cut'
        AND (m.role = 'user' OR m.summary = 1)
      ORDER BY m.ord
      LIMIT ?`,
      sessionId,
      from,
      // One more, to tell whether there is more
      OUTLINE_MAX_ITEMS + 1,
    );
    const next = rows.length > OUTLINE_MAX_ITEMS ? rows.pop()!.ord : undefined;
    const before = await this.writtenEarlier(sessionId);
    const items: HistoryOutlineItem[] = [];
    for (const row of rows) {
      const range = before.get(row.id);
      const item = {
        ord: row.ord,
        state: row.state,
        ts: row.ts,
        ...(range ? { before: range } : {}),
      };
      // One line per position. A user message VS Code summarized shows its
      // summary: that is where the compaction happened, and the message is
      // read with read(). VS Code's summary is in the summary chunks of the
      // message it is set on; cn's summary message is its own text
      items.push(
        row.summary
          ? {
              ...item,
              kind: "summary",
              text: outlineText(row.extra ?? row.head),
            }
          : { ...item, kind: "user", text: outlineText(row.head) },
      );
    }
    return { items, pending, ...(next === undefined ? {} : { next }) };
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** One line of an outline: whitespace collapsed, cut short */
function outlineText(text: string | null): string {
  const line = oneLine(text ?? "");
  if (!line) {
    return "(no text)";
  }
  const chars = Array.from(line);
  return chars.length > OUTLINE_TEXT_CHARS
    ? `${chars.slice(0, OUTLINE_TEXT_CHARS).join("")}…`
    : line;
}
