// The flip rule: whether checkpoint compaction may become the default. It
// compares a legacy and a checkpoint result set run on the same tasks,
// windows and repetitions, per model and window, and prints one verdict per
// criterion. A criterion with nothing to judge (no summary call, no prepared
// commit, no fact the session lost) is "n/a" and doesn't fail the flip.
//
//   node eval/context/compare.mjs --legacy results/legacy/results.jsonl \
//     --checkpoint results/checkpoint/results.jsonl
//
// A cell whose run or probes hit a provider error (a spent quota, a 429) says
// nothing about the strategy: it is dropped from both sides. Rows written
// before they carried `invalid` are re-judged from the cell folders next to
// their results file.
import { fileURLToPath } from "node:url";

import { readJudgedRuns } from "./report.mjs";

const sum = (runs, pick) =>
  runs.reduce((total, r) => total + (pick(r) ?? 0), 0);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 0;
};
const ratio = (a, b) => (b > 0 ? a / b : null);
const pct = (x) => (x === null ? "n/a" : `${(100 * x).toFixed(0)}%`);
const times = (x) => (x === null ? "n/a" : `${x.toFixed(2)}x`);
const key = (r) => `${r.task}/${r.rep}`;
const valid = (r) => !r.invalid && !r.error;
/** Repetitions of every task a model and window needs on both sides to decide */
const MIN_PAIRED_REPS = 2;
const ok = (cond) => (cond === null ? "n/a" : cond ? "pass" : "fail");

/** Recall over the regular probes: correct of graded */
const recallOf = (runs) =>
  ratio(
    sum(runs, (r) => r.recallCorrect),
    sum(runs, (r) => r.recallTotal),
  );

/** Facts the session no longer held, recalled: correct of asked */
const searchOnlyOf = (runs) =>
  ratio(
    sum(runs, (r) => r.searchOnlyCorrect),
    sum(runs, (r) => r.searchOnlyTotal),
  );

/**
 * Tasks worse in at least 2 of 3 repetitions (two thirds of them): a run is
 * worse when it failed where legacy's run of the same task and repetition
 * succeeded, or recalled less. Undefined when no run pairs up.
 */
function worseTasks(legacy, checkpoint) {
  const byKey = new Map(legacy.map((r) => [key(r), r]));
  const counts = new Map();
  for (const run of checkpoint) {
    const base = byKey.get(key(run));
    if (!base) continue;
    const lost =
      (base.success && !run.success) ||
      (run.recallScore ?? 0) < (base.recallScore ?? 0);
    const count = counts.get(run.task) ?? { worse: 0, reps: 0 };
    count.reps += 1;
    count.worse += lost ? 1 : 0;
    counts.set(run.task, count);
  }
  if (counts.size === 0) return undefined;
  return [...counts]
    .filter(([, c]) => c.worse > 0 && c.worse * 3 >= c.reps * 2)
    .map(([task]) => task);
}

/**
 * The criteria for one model and window: { name, legacy, checkpoint, rule,
 * verdict }, the verdict "pass", "fail" or "n/a"
 */
export function judge(legacy, checkpoint) {
  const rows = [];
  const add = (name, legacyText, checkpointText, rule, verdict) =>
    rows.push({
      name,
      legacy: legacyText,
      checkpoint: checkpointText,
      rule,
      verdict,
    });

  const successes = (runs) => runs.filter((r) => r.success).length;
  add(
    "success",
    `${successes(legacy)}/${legacy.length}`,
    `${successes(checkpoint)}/${checkpoint.length}`,
    "at least as many",
    ok(successes(checkpoint) >= successes(legacy)),
  );

  const worse = worseTasks(legacy, checkpoint);
  add(
    "no task worse in 2 of 3 runs",
    "",
    worse === undefined
      ? "n/a"
      : worse.length
        ? `worse: task ${worse.join(", ")}`
        : "none",
    "none",
    ok(worse === undefined ? null : worse.length === 0),
  );

  const recallL = recallOf(legacy);
  const recallC = recallOf(checkpoint);
  add(
    "recall",
    pct(recallL),
    pct(recallC),
    "at least legacy's",
    ok(recallL === null || recallC === null ? null : recallC >= recallL),
  );

  const lost = searchOnlyOf(checkpoint);
  add(
    "facts the session lost, recalled",
    pct(searchOnlyOf(legacy)),
    pct(lost),
    "at least 80%",
    ok(lost === null ? null : lost >= 0.8),
  );

  const loops = (runs) => runs.filter((r) => r.loop === true).length;
  add(
    "loops",
    String(loops(legacy)),
    String(loops(checkpoint)),
    "none",
    ok(
      checkpoint.some((r) => typeof r.loop === "boolean")
        ? loops(checkpoint) === 0
        : null,
    ),
  );

  const costL = sum(legacy, (r) => r.costUsd);
  const costC = sum(checkpoint, (r) => r.costUsd);
  const cost = ratio(costC, costL);
  add(
    "cost",
    `$${costL.toFixed(2)}`,
    `$${costC.toFixed(2)} (${times(cost)})`,
    "at most 1.10x",
    ok(cost === null ? null : cost <= 1.1),
  );

  const hit = (runs) =>
    ratio(
      sum(runs, (r) => r.compactionCachedTokens),
      sum(runs, (r) => r.compactionInputTokens),
    );
  add(
    "summary calls read from the cache",
    pct(hit(legacy)),
    pct(hit(checkpoint)),
    "at least 50%",
    ok(hit(checkpoint) === null ? null : hit(checkpoint) >= 0.5),
  );

  const wallL = median(legacy.map((r) => r.wallMs));
  const wallC = median(checkpoint.map((r) => r.wallMs));
  const wall = ratio(wallC, wallL);
  add(
    "median wall time",
    `${(wallL / 1000).toFixed(0)} s`,
    `${(wallC / 1000).toFixed(0)} s (${times(wall)})`,
    "at most 1.15x",
    ok(wall === null ? null : wall <= 1.15),
  );

  // A wait no preparation could have avoided doesn't count: one started at
  // or past the threshold, or after a step larger than the band
  const ready = ratio(
    sum(checkpoint, (r) => r.preparedReady),
    sum(checkpoint, (r) => r.preparedCommits) -
      sum(checkpoint, (r) => r.preparedStartedOver) -
      sum(checkpoint, (r) => r.preparedBigStep),
  );
  add(
    "prepared commits ready",
    "",
    pct(ready),
    "at least 80%, not counting waits for a preparation started past the threshold or after a step larger than the band",
    ok(ready === null ? null : ready >= 0.8),
  );

  const unused = ratio(
    sum(checkpoint, (r) => r.preparedUnusedCostUsd),
    costC,
  );
  add(
    "unused preparations",
    "",
    pct(unused),
    "at most 5% of cost",
    ok(unused === null ? null : unused <= 0.05),
  );
  return rows;
}

/** The last valid row of each task and repetition */
const lastValid = (runs) => {
  const byKey = new Map();
  for (const r of runs) if (valid(r)) byKey.set(key(r), r);
  return byKey;
};

/** The waits of the prepared commits that weren't ready, as an info line */
function preparedWaitLine(checkpoint) {
  const commits = sum(checkpoint, (r) => r.preparedCommits);
  if (commits === 0) return undefined;
  const waits = checkpoint.flatMap((r) =>
    Array.isArray(r.preparedWaitedMs) ? r.preparedWaitedMs : [],
  );
  const late = commits - sum(checkpoint, (r) => r.preparedReady);
  const over = sum(checkpoint, (r) => r.preparedStartedOver);
  const big = sum(checkpoint, (r) => r.preparedBigStep);
  const reasons = [
    over && `${over} started past the threshold`,
    big && `${big} after a step larger than the band`,
  ].filter(Boolean);
  const skipped = reasons.length ? ` (${reasons.join(", ")}: not counted)` : "";
  const wait = waits.length ? `${(median(waits) / 1000).toFixed(1)} s` : "n/a";
  return `Prepared commits not ready: ${late} of ${commits}${skipped}, median wait ${wait}.`;
}

/** One section per model and window, and whether every criterion holds */
export function compare(legacyRuns, checkpointRuns) {
  const out = ["# Checkpoint vs legacy: the flip rule", ""];
  let flip = checkpointRuns.length > 0;
  const groups = new Set(
    checkpointRuns.map((r) => JSON.stringify([r.model, r.window])),
  );
  const ordered = [...groups]
    .map((g) => JSON.parse(g))
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || a[1] - b[1]);
  for (const [model, window] of ordered) {
    const of = (runs) =>
      runs.filter((r) => r.model === model && r.window === window);
    const legacyAll = of(legacyRuns);
    // Both sides keep one valid row per cell, the last one in the files, and
    // only the cells both have
    const legacyBy = lastValid(legacyAll);
    const checkpointBy = lastValid(of(checkpointRuns));
    const cells = new Set([
      ...legacyAll.map(key),
      ...of(checkpointRuns).map(key),
    ]);
    const paired = [...checkpointBy.keys()].filter((k) => legacyBy.has(k));
    const legacy = paired.map((k) => legacyBy.get(k));
    const checkpoint = paired.map((k) => checkpointBy.get(k));
    const skipped = cells.size - paired.length;
    out.push(
      `## ${model}, window ${window.toLocaleString("en-US")} (${legacy.length} legacy runs, ${checkpoint.length} checkpoint runs)${skipped ? ` (${skipped} cells skipped: provider errors or missing)` : ""}`,
      "",
    );
    if (legacyAll.length === 0) {
      out.push("No legacy runs to compare with.", "");
      flip = false;
      continue;
    }
    if (paired.length === 0) {
      out.push("No cell has a valid run on both sides.", "");
      flip = false;
      continue;
    }
    // Cells voided by the provider leave too little to judge a task by
    const thin = [...new Set([...cells].map((k) => k.split("/")[0]))].filter(
      (task) =>
        paired.filter((k) => k.split("/")[0] === task).length < MIN_PAIRED_REPS,
    );
    const rows = judge(legacy, checkpoint);
    out.push(
      "| criterion | legacy | checkpoint | rule | verdict |",
      "| --- | --- | --- | --- | --- |",
      ...rows.map(
        (r) =>
          `| ${r.name} | ${r.legacy} | ${r.checkpoint} | ${r.rule} | ${r.verdict} |`,
      ),
      "",
    );
    const waitLine = preparedWaitLine(checkpoint);
    if (waitLine) out.push(waitLine, "");
    if (thin.length) {
      out.push(
        `Too few valid cells to decide: task ${thin.join(", ")} has fewer than ${MIN_PAIRED_REPS} repetitions valid on both sides.`,
        "",
      );
      flip = false;
    }
    flip &&= rows.every((r) => r.verdict !== "fail");
  }
  out.push(
    flip
      ? "**Flip: yes.** No criterion fails on any model and window."
      : "**Flip: no.** At least one criterion fails, or a model and window has no legacy runs or too few valid cells.",
  );
  return { flip, text: out.join("\n") };
}

/** The file arguments after a flag, up to the next flag */
function filesAfter(args, flag) {
  const start = args.indexOf(flag);
  if (start === -1) return [];
  const rest = args.slice(start + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const legacy = filesAfter(args, "--legacy");
  const checkpoint = filesAfter(args, "--checkpoint");
  if (legacy.length === 0 || checkpoint.length === 0) {
    console.error(
      "usage: node eval/context/compare.mjs --legacy <results.jsonl>... --checkpoint <results.jsonl>...",
    );
    process.exit(2);
  }
  console.log(compare(readJudgedRuns(legacy), readJudgedRuns(checkpoint)).text);
}
