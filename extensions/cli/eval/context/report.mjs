// Builds report.md from one or more results.jsonl files: one table per
// context window (and per variant label when files hold several), one row per
// task, each cell "median / mean" over the repetitions.
//
//   node eval/context/report.mjs results/a/results.jsonl results/b/results.jsonl
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { cellProviderError } from "./metrics.mjs";

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 0;
};

const fmt = (n, digits = 0) =>
  n >= 10000
    ? `${(n / 1000).toFixed(0)}k`
    : Number(n.toFixed(digits)).toLocaleString("en-US");

const COLUMNS = [
  ["compactions", (r) => r.compactions, 1],
  ["input tokens", (r) => r.inputTokens, 0],
  ["cached", (r) => r.cachedTokens, 0],
  ["cache write", (r) => r.cacheWriteTokens, 0],
  [
    "hit %",
    (r) => (r.inputTokens ? (100 * r.cachedTokens) / r.inputTokens : null),
    0,
  ],
  ["prefix breaks", (r) => r.prefixBreaks, 1],
  ["reasoning drops", (r) => r.reasoningDrops, 1],
  ["output", (r) => r.outputTokens, 0],
  ["cost $", (r) => r.costUsd, 3],
  ["wall s", (r) => r.wallMs / 1000, 0],
  [
    "recall %",
    (r) => (r.recallTotal ? (100 * r.recallCorrect) / r.recallTotal : null),
    0,
  ],
  [
    "search-only %",
    (r) =>
      r.searchOnlyTotal
        ? (100 * r.searchOnlyCorrect) / r.searchOnlyTotal
        : null,
    0,
  ],
  ["recall tool calls", (r) => r.recallToolCalls, 1],
  ["re-reads", (r) => r.rereads, 1],
  ["over window", (r) => r.overWindow, 1],
  ["peak input", (r) => r.peakInputTokens, 0],
  ["folded", (r) => r.foldedMessages, 1],
  ["blocked", (r) => r.compactionsBlocked, 1],
  ["compaction $", (r) => r.compactionCostUsd, 3],
  [
    "compaction hit %",
    (r) =>
      r.compactionInputTokens
        ? (100 * r.compactionCachedTokens) / r.compactionInputTokens
        : null,
    0,
  ],
  ["prepared", (r) => r.preparedCommits, 1],
  ["prepared ready", (r) => r.preparedReady, 1],
  ["started over", (r) => r.preparedStartedOver, 1],
  ["big step", (r) => r.preparedBigStep, 1],
  ["unused prep $", (r) => r.preparedUnusedCostUsd, 3],
];

/** A run that measures the strategy: no provider error, no runner failure */
export const isValid = (r) => !r.invalid && !r.error;

/**
 * One row per cell (label, model, window, task, repetition): the last valid
 * one, or the last one when none is valid. A re-run replaces the row before
 * it, and an invalid row never replaces a valid one.
 */
export function latestRows(runs) {
  const byCell = new Map();
  for (const r of runs) {
    const key = JSON.stringify([
      r.label ?? "default",
      r.model,
      r.window,
      r.task,
      r.rep,
    ]);
    const before = byCell.get(key);
    if (!before || isValid(r) || !isValid(before)) byCell.set(key, r);
  }
  return [...byCell.values()];
}

function cell(runs, pick, digits) {
  const values = runs.map(pick).filter((v) => typeof v === "number");
  if (values.length === 0) return "n/a";
  return `${fmt(median(values), digits)} / ${fmt(mean(values), digits)}`;
}

function table(runs) {
  const head = [
    "task",
    "runs",
    "invalid",
    "success",
    "limit",
    "loops",
    ...COLUMNS.map((c) => c[0]),
  ];
  const rows = [head, head.map(() => "---")];
  const byTask = Map.groupBy(runs, (r) => r.task);
  for (const [task, cells] of [...byTask].sort((a, b) => a[0] - b[0])) {
    // The metrics are of the valid runs; a cell with none is counted only
    const group = cells.filter(isValid);
    const count = (pred) => group.filter(pred).length;
    const errors = cells.filter((r) => r.error).length;
    const invalid = cells.length - group.length;
    rows.push([
      `${task} ${cells[0].taskName}`,
      group.length,
      errors ? `${invalid} (${errors} failed to run)` : invalid,
      `${count((r) => r.success)}/${group.length}`,
      count((r) => r.limitReached),
      // Loops need the request files (NEXTCLI_TRACE=full, adapters that
      // write them); without them a run has no loop count
      group.some((r) => typeof r.loop === "boolean")
        ? count((r) => r.loop === true)
        : "n/a",
      ...COLUMNS.map(([, pick, digits]) => cell(group, pick, digits)),
    ]);
  }
  return rows.map((row) => `| ${row.join(" | ")} |`).join("\n");
}

export function buildReport(allRuns) {
  const out = ["# Context eval report", ""];
  // What was spent includes every row; the metrics count each cell once
  const spentOn = Map.groupBy(allRuns, (r) =>
    JSON.stringify([r.window, r.label ?? "default"]),
  );
  const runs = latestRows(allRuns);
  out.push(
    `${runs.filter(isValid).length} valid runs. Cells are median / mean over the valid repetitions; "invalid" counts repetitions with no valid run (a provider error, or the runner failed), and a re-run replaces the row before it. "limit" counts runs that ended on a --max-* limit (exit 3), "loops" runs that repeated an identical tool call 4 times or more. \`n/a\` means the trace had no tool arguments (run with --trace full).`,
    "",
  );
  const labels = [...new Set(runs.map((r) => r.label ?? "default"))];
  const windows = [...new Set(runs.map((r) => r.window))].sort((a, b) => a - b);
  for (const window of windows) {
    for (const label of labels) {
      const group = runs.filter(
        (r) => r.window === window && (r.label ?? "default") === label,
      );
      if (group.length === 0) continue;
      out.push(
        `## Window ${window.toLocaleString("en-US")} tokens, ${label} (${group[0].model})`,
        "",
      );
      out.push(table(group), "");
      const probeCost = (
        spentOn.get(JSON.stringify([window, label])) ?? []
      ).reduce((s, r) => s + (r.probeCostUsd ?? 0), 0);
      out.push(
        `The recall probes are not in the metrics above; they cost $${probeCost.toFixed(3)} in total.`,
        "",
      );
    }
  }
  return out.join("\n");
}

export function readRuns(files) {
  return files.flatMap((file) =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  );
}

/**
 * The rows of results files, each row written before rows carried `invalid`
 * judged from its cell folder next to its file
 */
export function readJudgedRuns(files) {
  return files.flatMap((file) =>
    readRuns([file]).map((row) => {
      if (row.invalid !== undefined || !row.runId) return row;
      const found = cellProviderError(
        path.join(path.dirname(file), row.runId),
        row.runId,
      );
      return found ? { ...row, invalid: true, providerError: found } : row;
    }),
  );
}

export function writeReport(resultFiles, outFile) {
  fs.writeFileSync(outFile, buildReport(readJudgedRuns(resultFiles)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("usage: node eval/context/report.mjs <results.jsonl>...");
    process.exit(2);
  }
  console.log(buildReport(readJudgedRuns(files)));
}
