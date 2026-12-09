# Context eval

A hand-run harness that measures how `cn` copes with long agent tasks when its context fills up and compaction runs. It exists to give the current compaction ("legacy") a baseline, and to compare it with a new strategy later.

It is not part of CI and not in the npm package (`package.json` `files` lists only `dist`). Nothing here runs unless you start it.

## What it measures

Each run is one task, in one context window, for one repetition:

1. `fixture/generate.mjs` writes a small TypeScript repo into a temp folder. It is seeded, so a seed gives the same files. It plants exact facts:
   - a requirement in the prompt;
   - a value in a file the run reads;
   - a vendored file that must stay untouched;
   - an error from `scripts/verify.mjs` with a code and a fix;
   - two facts in `docs/CONTEXT.md` that no task needs again: a release codename and an on-call contact.
2. `cn -p --format json` does the task (`tasks.mjs` has the 9 tasks), with `NEXTCLI_TRACE=full` on.
   - Tasks 1 to 7 stress the context by size.
   - Tasks 8 and 9 can only be done by reading large files in full. Task 8 is a semantic review of 15 modules; task 9 applies settings from 10 design notes, whose numbers are written in words. So a model that greps instead of reading (Claude does) still fills the window.
3. A shell check says whether the task succeeded, plus whether the vendored file is unchanged.
4. Seven recall probes are asked afterwards, each in the resumed session (`--resume`). Each has an exact expected answer.
   - Five cover the requirement from message 1, a value read from a tool output, a decision made mid-run, the list of files edited, and an error and its fix.
   - Two ask for the `docs/CONTEXT.md` facts.
   - The probe may use a tool that searches or reads the conversation's history, where the mode offers one: headless checkpoint mode offers `SearchHistory` and `ReadHistory`. Every other tool is excluded.
   - Each probe records whether its answer was still in the live session (`inContext`) and how many history-tool calls it made (`recallCalls`).
   - The two `CONTEXT.md` probes whose answer the session had lost are the "search-only" probes (`searchOnlyCorrect` / `searchOnlyTotal`). Only the history can answer them.

Per run (`results.jsonl`): success, compactions (compacted, failed, cancelled), input, cached, cache-write and output tokens, prefix breaks (requests whose trace `prefix.extendsPrevious` is false: the model, its settings, the tools, the system prompt or an earlier message changed within the conversation, so the provider can't reuse its cached prefix), reasoning drops (requests whose only change is an earlier reasoning text: a cache miss on DeepSeek and Qwen, not on Anthropic), tool calls dropped from summary calls, cost, wall time, exit code 3 (a limit was reached), repeated identical tool calls (`loop` is 4 or more), recall accuracy over the five regular probes, search-only recall, history-tool calls in the probes, files re-read after a compaction, peak input, folded messages, and the summary calls' prompt and cached tokens (`compactionInputTokens`, `compactionCachedTokens`). The compaction numbers come from the `context.compaction` trace events (trigger, tokens before and after, what the summary request cut, duration), the token and cost numbers from the `llm.request` lines.

Re-reads need the tool arguments, and a `basic` trace only has tool names. So the runner defaults to `NEXTCLI_TRACE=full`, whose request files hold the whole conversation, and takes every `Read` call from them. A re-read is a `Read` of a path that an earlier `Read` already returned, after a compaction in between. With `--trace basic` the re-read column is `n/a`.

How the probes stay out of the metrics: they write their own trace to `<run>/probe-trace/`. The session files and the history index (`index/`) are put back to what the task left before each probe, so a probe never sees another one. Their cost is reported separately.

## Run it

Install and build the CLI first:

```bash
cd extensions/cli && npm ci && npm run build
```

`--config` is a `cn` config.yaml with the model. The runner copies it into a temp `CONTINUE_GLOBAL_DIR`, keeps only the named model and sets its `defaultCompletionOptions.contextLength` to each window. It copies the `.env` that holds the `${{ secrets.X }}` values (`--secrets`, default `~/.continue/.env`) next to it, and deletes the whole folder when the run ends. The saved stdout and stderr have those values replaced.

Cost warning: this spends your API key. One run is a whole agent job plus 7 probes; 9 tasks x 2 windows x 3 reps is 54 runs. Pilot first:

```bash
node eval/context/run.mjs --config ~/cn-eval.yaml --model my-model \
  --tasks 1 --windows 64000 --reps 1 --max-cost 2
```

`--max-cost` caps each cn call. `--max-total-cost` stops starting new runs once the runs so far cost that much. Check the plan without calling anything:

```bash
node eval/context/run.mjs --dry-run --tasks 1,2
```

The full baseline:

```bash
node eval/context/run.mjs --config ~/cn-eval.yaml --model my-model \
  --windows 64000,128000 --reps 3 --max-cost 5 --max-total-cost 150 \
  --label legacy --out eval/context/results/legacy
```

A provider error voids a cell. A run or probe whose last `llm.request` in the trace has HTTP status 429, 401, 403 or 5xx, or whose stderr summary line starts with such a status or mentions a quota or rate limit, gets `invalid: true` and a `providerError` (`status`, `message`, `where`: `run` or `probe:<id>`) in its row. The status may start the error text instead: `429 …` from OpenAI's client, `HTTP 401 from <url>: …` from Anthropic's. cn's own errors (such as "The model finished without writing an answer.") and failed checks are not provider errors. Each probe's stderr is saved in `probe-trace/<id>/stderr.txt`. A runner exception is `invalid` too. When the message says the quota is exhausted, the runner stops starting cells and prints the exact command that continues once it resets.

To continue or redo cells in an existing `--out`:

- `--resume` skips the cells that already have a valid row in `results.jsonl` (last row of a cell wins). A row without the `invalid` flag, written before it existed, is judged again from the cell's `stderr.txt`, `trace/` and `probe-trace/`.
- `--only t5-w64000-r1,t6-w48000-r2` runs exactly those cells. The ids must fall within `--tasks`, `--windows` and `--reps`.
- A cell that runs again starts from an empty folder, so old and new traces don't mix. New rows are appended; `report.mjs` counts every row and shows the invalid ones in its `invalid` column.

Options: `--tasks 1,2,...`, `--cn <dist/cn.js>`, `--seed`, `--timeout-min`, `--keep-work` (keep each project folder under the run's folder), `--trace basic|full`.

Output in `--out` (default `eval/context/results/<time>/`, which git ignores): `results.jsonl` (one line per run), `report.md` (a table per window, one row per task, median / mean per metric), and per run `stdout.txt`, `stderr.txt`, `check.txt`, `trace/`, `probe-trace/`.

To rebuild a report, or put several result files in one: `node eval/context/report.mjs a/results.jsonl b/results.jsonl`.

## Compare two strategies

`--env KEY=VALUE` (repeatable) adds environment variables to every cn call. Run the same tasks, windows, reps and seed twice and give each a label:

```bash
node eval/context/run.mjs --config ~/cn-eval.yaml --model my-model --label legacy \
  --env NEXTCLI_COMPACTION=legacy --out eval/context/results/legacy
node eval/context/run.mjs --config ~/cn-eval.yaml --model my-model --label checkpoint \
  --env NEXTCLI_COMPACTION=checkpoint --out eval/context/results/checkpoint
node eval/context/report.mjs eval/context/results/legacy/results.jsonl \
  eval/context/results/checkpoint/results.jsonl > eval/context/results/compare.md
```

The report then has a table per window and label. `compare.mjs` applies the flip rule and prints a verdict per criterion, per model and window:

```bash
node eval/context/compare.mjs --legacy eval/context/results/legacy/results.jsonl \
  --checkpoint eval/context/results/checkpoint/results.jsonl
```

It pairs runs by task and repetition. Per model and window it keeps the last valid row of each cell across all files and drops a cell from both sides when either has none (a provider error or a missing run); the section header says `(N cells skipped: provider errors or missing)`. Rows without the `invalid` flag are judged from the cell folders next to their results file, so an old run that hit a quota compares correctly. Below each table, an info line (not a criterion) gives the prepared commits that weren't ready, how many of them the readiness criterion leaves out and why, and their median wait (`preparedWaitedMs`, recorded by newer runs). Checkpoint becomes the default only if, on every model and window, nothing fails:

- it succeeds at least as often;
- no task is worse (failed where legacy succeeded, or recalled less) in 2 of 3 repetitions;
- recall over the regular probes is at least legacy's;
- at least 80% of the search-only probes are correct;
- there are no loops;
- cost is at most 1.10x;
- at least half of the summary calls' prompt tokens are read from the cache;
- median wall time is at most 1.15x;
- at least 80% of prepared commits are ready, not counting waits no preparation could have avoided (see below);
- unused preparations cost at most 5% of the run.

A criterion with nothing to judge (no compaction, so no lost fact or summary call) is `n/a` and doesn't fail. Legacy and checkpoint must be run on the same commit and probes: a baseline from an older harness doesn't compare. `NEXTCLI_COMPACTION=checkpoint` turns on checkpoint compaction (see the CLI docs' Compaction section). A summary call is counted by its `purpose: "summary"` trace tag; traces from before the tag fall back to the calls inside a compaction's time window. A check the checkpoint engine's limits stopped is a `blocked` compaction event, counted as `compactionsBlocked`, not as a compaction. A summary prepared in the background shows as `preparedCommits` when used (`preparedReady` of them were done before they were needed), or `preparedUnused` with the cost of its calls in `preparedUnusedCostUsd`: the flip rule wants at least 80% of commits ready and unused preparations at no more than 5% of the run's cost.

A prepared commit's trace event carries `startTokens`, the trigger's count (the provider's, by the anchor) when its preparation started; the policy then (`threshold`, `prepareAt`, `waitAt`); and `stepTokens`, what the step before the commit added by the provider's count (absent when the count wasn't anchored on the request before it). The readiness criterion leaves out two kinds of wait, each counted once under the first that applies:

- `preparedStartedOver`: the preparation started at or past the threshold. One step took the input from below `prepareAt` past it, or nothing was worth folding before, so it had no room to finish before it was needed.
- `preparedBigStep`: the step before the commit alone added more than the band from `prepareAt` to `waitAt` (10.8K at 48K, 14K at 64K and 26.8K at 128K, with a 16K reserve). No preparation runs that far ahead, whenever it started.

Both happen most at small windows, where one large read or command output is bigger than the band. Traces from before these fields count every wait.

## Smoke test without a provider

`--mock` points cn at a local fake model (`mock-server.mjs`) and needs no config or key:

```bash
node eval/context/run.mjs --mock --tasks 5 --windows 64000 --reps 1 --out /tmp/eval-smoke
```

The fake reads task 5's three logs and one of them again, writes a canned summary when asked to compact (legacy's prompt or the checkpoint instruction), and gives a canned reply to every probe. Add `--env NEXTCLI_COMPACTION=checkpoint` to smoke-test checkpoint mode. Its script fits task 5 only, and starts over for each run. So the task fails its check and recall is low. It only proves the pipeline: generate, run, check, probes, metrics, report. The numbers mean nothing.

## Limits

- The task run passes `--allow` for Bash, Write, Edit and MultiEdit: the tasks edit files and run `node` and `tsc`, which headless `cn` refuses otherwise. So the model can run any shell command in the generated project, with your user's rights (`cn` still strips secret-like environment variables). Run it where that is acceptable, or in a container.
- The fixture is small and synthetic. Tasks 1 to 7 stress the context by size (about 50K to 75K tokens of reads per task), and tasks 8 and 9 by about 90K to 105K tokens that must be read in full, not by difficulty.
- A summary call is found by its `purpose: "summary"` tag. Only traces from before the tag fall back to the time window of a `context.compaction` event.
- Checkpoint mode keeps the newest messages whole. When the newest tool output alone is larger than the window (the mock's 19K-token log in a 16K window), it can't compact and leaves the conversation as it is; legacy summarizes everything instead.
- Cost uses cn's own price table (`priced` in the trace); a model with an estimated price gives an estimated cost.
- Re-reads and loops come from the request files of `NEXTCLI_TRACE=full`. Bedrock, the `gemini` provider and streaming Gemini on Vertex send requests through their own SDKs and write none, so both columns are `n/a` for them.
- A run that hits `--timeout-min` is stopped with every command cn started. A command the agent leaves running in the background after cn exits normally is not stopped.
