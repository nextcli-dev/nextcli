import { execSync, fork } from "child_process";
import fs from "fs";
import path from "path";

import chalk from "chalk";
import type { Command } from "commander";
import React from "react";

import { isFilePath } from "../configLoader.js";
import { isRulePath } from "../hubLoader.js";
import { configureConsoleForHeadless } from "../init.js";
import { configureAgentLoopLimits } from "../stream/agentLoopLimits.js";
import { logger } from "../util/logger.js";

import { ExtendedCommandOptions } from "./BaseCommandOptions.js";
import { EXIT_CODE_LIMIT_REACHED } from "./headlessRunSummary.js";
import type { DiffContext } from "./review/diffContext.js";
import { computeDiffContext } from "./review/diffContext.js";
import type { ReviewResult } from "./review/renderReport.js";
import { renderReport } from "./review/renderReport.js";
import { applicableReviews, resolveReviews } from "./review/resolveReviews.js";
import { ReviewProgress } from "./review/ReviewProgress.js";
import type { ReviewState } from "./review/ReviewProgress.js";
import type { WorkerConfig, WorkerResult } from "./review/reviewWorker.js";
import { createWorktree, cleanupWorktree } from "./review/worktree.js";

/** What --format takes; text is the default */
const REPORT_FORMATS = ["text", "json"];

/**
 * The root options cn review takes. The workers get the ones that restrict
 * them (--readonly, --exclude, --ask, the --max-* limits) and never one that
 * adds tools or access: they read untrusted code with the closed headless
 * defaults plus the write tools. The --max-* limits apply to each check.
 */
const REVIEW_ROOT_OPTIONS = new Set([
  "config",
  "org",
  "rule",
  "readonly",
  "exclude",
  "ask",
  "maxTurns",
  "maxSessionTokens",
  "maxCost",
  "maxTime",
  "effort",
  // commander gives --format to the root wherever it is written
  "format",
  // Read by the preAction hook in index.ts
  "verbose",
  "logLevel",
  "trustWorkspace",
  // Reviews never take snapshots
  "snapshots",
]);

/** The root options above, as `cn review --help` lists them */
export const REVIEW_HELP_TEXT = `
These cn options also apply:
  --config, --org, --rule           as for cn
  --readonly                        review without editing: each check answers
                                    PASS or FAIL with findings, and fails on FAIL
  --exclude <tool>, --ask <tool>    restrict a worker's tools (ask is refused)
  --max-turns, --max-session-tokens, --max-cost, --max-time, --effort
                                    apply to each check, which runs in its own worker
Options that add tools or access (--allow, --auto, --pass-env,
--allow-private-fetch) are refused: workers keep the closed headless defaults.
`;

/**
 * The options for cn review: the subcommand's own, and the root options it
 * takes. A root option it doesn't take is an error, never silently dropped.
 */
export function reviewOptions(
  program: Command,
  options: ReviewOptions,
): ReviewOptions {
  const root = program.opts();
  const refused = Object.keys(root).filter(
    (name) =>
      program.getOptionValueSource(name) === "cli" &&
      !REVIEW_ROOT_OPTIONS.has(name),
  );
  if (refused.length > 0) {
    const flags = refused.map(
      (name) =>
        program.options.find((o) => o.attributeName() === name)?.long ?? name,
    );
    throw new Error(
      `cn review doesn't take ${flags.join(", ")}. See cn review --help for the options it takes.`,
    );
  }

  const merged: ReviewOptions = { ...options };
  for (const name of REVIEW_ROOT_OPTIONS) {
    const key = name as keyof ReviewOptions;
    if (merged[key] === undefined && root[name] !== undefined) {
      (merged as Record<string, unknown>)[name] = root[name];
    }
  }
  return merged;
}

export interface ReviewOptions extends ExtendedCommandOptions {
  base?: string;
  format?: string;
  fix?: boolean;
  patch?: boolean;
  failFast?: boolean;
  reviewAgents?: string[];
}

/**
 * The worker chdirs into the review worktree (in the temp dir) before it loads
 * --config and --rule, so relative file paths must be made absolute against the
 * user's working directory first. Slugs, inline rule content, absolute paths,
 * `~` paths and `file://` URLs pass through unchanged; downstream loaders
 * expand `~` and read `file://` themselves. `isRulePath` is only a heuristic
 * (inline text like "Avoid default exports in index.js" matches it), so a
 * --rule value is rewritten only when it names an existing file under cwd.
 */
export function resolveCliPathOptions(
  options: Pick<ReviewOptions, "config" | "rule">,
  cwd: string = process.cwd(),
): { config?: string; rule?: string[] } {
  const isRelativePath = (p: string) =>
    !path.isAbsolute(p) && !p.startsWith("~") && !p.startsWith("file://");

  const config =
    options.config &&
    isFilePath(options.config) &&
    isRelativePath(options.config)
      ? path.resolve(cwd, options.config)
      : options.config;

  const rule = options.rule?.map((r) => {
    const trimmed = r.trim();
    if (!isRulePath(r) || !isRelativePath(trimmed)) return r;
    const resolved = path.resolve(cwd, trimmed);
    return fs.existsSync(resolved) ? resolved : r;
  });

  return { config, rule };
}

/**
 * Run a single review in a forked worker process.
 */
/** Kept beyond --max-time for the final answer, as in nextcli-checks */
const MAX_TIME_MARGIN_SECONDS = 60;
const DEFAULT_TIMEOUT_SECONDS = 5 * 60;

export async function runReviewInWorker(
  agentSource: string,
  worktreePath: string,
  diffContext: DiffContext,
  options: ReviewOptions,
): Promise<WorkerResult> {
  return new Promise<WorkerResult>((resolve, _reject) => {
    // Fork the current CLI entry point with the internal worker flag
    const workerPath = process.argv[1];
    const child = fork(workerPath, ["--internal-review-worker"], {
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      env: {
        ...process.env,
        // Ensure the worker can find its config
        NODE_OPTIONS: process.env.NODE_OPTIONS || "",
        // The worker never parses flags, so --log-level and --verbose reach
        // it only this way
        NEXTCLI_LOG_LEVEL: logger.getLevel(),
      },
    });

    let settled = false;

    // With --max-time the worker gives a final answer before its deadline;
    // this only stops a worker that didn't
    const timeoutSeconds = options.maxTime
      ? Number(options.maxTime) + MAX_TIME_MARGIN_SECONDS
      : DEFAULT_TIMEOUT_SECONDS;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        resolve({
          patch: "",
          agentOutput: "",
          duration: 0,
          error: `Review timed out after ${timeoutSeconds} seconds`,
        });
      }
    }, timeoutSeconds * 1000);

    child.on("message", (msg: { type: string; result?: WorkerResult }) => {
      if (msg.type === "ready") {
        // Worker is ready, send the config
        const config: WorkerConfig = {
          agentSource,
          worktreePath,
          diffContext,
          options: {
            ...resolveCliPathOptions(options),
            org: options.org,
            readonly: options.readonly,
            exclude: options.exclude,
            ask: options.ask,
            maxTurns: options.maxTurns,
            maxSessionTokens: options.maxSessionTokens,
            maxCost: options.maxCost,
            maxTime: options.maxTime,
            effort: options.effort,
          },
        };
        child.send({ type: "run-review", config });
      } else if (msg.type === "result" && msg.result) {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          resolve(msg.result);
        }
      }
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        resolve({
          patch: "",
          agentOutput: "",
          duration: 0,
          error: err.message,
        });
      }
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        if (code !== 0) {
          resolve({
            patch: "",
            agentOutput: "",
            duration: 0,
            error: `Worker exited with code ${code}`,
          });
        }
      }
    });

    // Capture stderr for debugging
    if (child.stderr) {
      let stderr = "";
      child.stderr.on("data", (data: Buffer) => {
        stderr += data.toString();
      });
      child.on("exit", () => {
        if (stderr.trim()) {
          logger.debug("Worker stderr:", { stderr: stderr.trim() });
        }
      });
    }
  });
}

/**
 * Apply patches to the real working tree (--fix mode).
 */
function applyPatches(
  results: ReviewResult[],
  log: (message: string) => void,
): void {
  const patchResults = results.filter(
    (r) => r.status === "fail" && r.patch.trim(),
  );

  if (patchResults.length === 0) {
    log(chalk.dim("No patches to apply."));
    return;
  }

  let applied = 0;
  let failed = 0;

  for (const result of patchResults) {
    try {
      // Dry-run first
      execSync("git apply --check -", {
        input: result.patch,
        stdio: ["pipe", "pipe", "pipe"],
      });
      // Actually apply
      execSync("git apply -", {
        input: result.patch,
        stdio: ["pipe", "pipe", "pipe"],
      });
      applied++;
      log(chalk.green(`  ✓ Applied patch from ${result.name}`));
    } catch {
      failed++;
      log(
        chalk.red(
          `  ✗ Could not apply patch from ${result.name} (conflict with working tree)`,
        ),
      );
    }
  }

  log(
    `\nApplied ${applied}/${patchResults.length} patches.` +
      (failed > 0 ? ` ${failed} had conflicts (see above).` : ""),
  );
}

/**
 * Mutable props bag for the live Ink UI so we can update it progressively.
 */
interface LiveUIProps {
  checks: ReviewState[];
  baseBranch?: string;
  changedFileCount?: number;
  loading?: boolean;
}

/**
 * Mount the Ink live progress UI or return a no-op for non-TTY / special modes.
 */
async function mountProgressUI(
  props: LiveUIProps,
  options: ReviewOptions,
): Promise<{ rerender: () => void; unmount: () => void }> {
  const useLiveUI =
    process.stdout.isTTY && !options.patch && options.format !== "json";

  if (!useLiveUI) {
    return {
      rerender: () => {},
      unmount: () => {},
    };
  }

  const { render } = await import("ink");
  const instance = render(React.createElement(ReviewProgress, props));
  return {
    rerender: () =>
      instance.rerender(React.createElement(ReviewProgress, props)),
    unmount: () => instance.unmount(),
  };
}

/**
 * Output results and exit with appropriate code.
 */
function outputResultsAndExit(
  results: ReviewResult[],
  diffContext: DiffContext,
  options: ReviewOptions,
): void {
  const format = options.format === "json" ? "json" : "text";
  const report = renderReport(results, {
    baseBranch: diffContext.baseBranch,
    changedFileCount: diffContext.changedFiles.length,
    format,
  });

  if (options.patch) {
    // stdout holds only the patches; say on stderr why a check has none
    for (const result of results.filter((r) => r.status === "error")) {
      console.error(`✗ ${result.name}: ${result.error || "Unknown error"}`);
    }
    const allPatches = results
      .filter((r) => r.patch.trim())
      .map((r) => r.patch)
      .join("\n");
    process.stdout.write(allPatches);
    process.exit(reviewExitCode(results));
  }

  console.log("\n" + report);

  if (options.fix) {
    // With --format json, stdout holds only the report
    const log = format === "json" ? console.error : console.log;
    log(chalk.dim("\nApplying fixes..."));
    applyPatches(results, log);
  }

  process.exit(reviewExitCode(results));
}

/**
 * 1 when a check failed, or errored for a reason other than a --max-* limit;
 * otherwise 3, as for cn -p, when a check stopped at a limit; otherwise 0
 */
export function reviewExitCode(results: ReviewResult[]): number {
  if (
    results.some(
      (r) => r.status === "fail" || (r.status === "error" && !r.limitReached),
    )
  ) {
    return 1;
  }
  return results.some((r) => r.limitReached) ? EXIT_CODE_LIMIT_REACHED : 0;
}

/**
 * Ends a review that ran no check: the message as text, or an empty report
 * with --format json, so a script always gets JSON.
 */
function exitWithoutChecks(
  diffContext: DiffContext,
  options: ReviewOptions,
  message: string,
  hint = "",
): never {
  if (options.format === "json") {
    console.log(
      renderReport([], {
        baseBranch: diffContext.baseBranch,
        changedFileCount: diffContext.changedFiles.length,
        format: "json",
        message: message.trim(),
      }),
    );
  } else {
    console.log(chalk.yellow(message) + hint);
  }
  process.exit(0);
}

/**
 * Main review command handler.
 */
export async function review(options: ReviewOptions = {}): Promise<void> {
  configureConsoleForHeadless(false);

  if (
    options.format !== undefined &&
    !REPORT_FORMATS.includes(options.format)
  ) {
    console.error(
      `Error: --format must be ${REPORT_FORMATS.join(" or ")} (got "${options.format}").`,
    );
    process.exit(1);
  }

  if (options.readonly && (options.fix || options.patch)) {
    console.error(
      "Error: a --readonly review suggests no patches, so --fix and --patch don't apply.",
    );
    process.exit(1);
  }

  // A bad --max-* value fails here, before any worktree is made. The
  // workers set the same limits for themselves.
  try {
    configureAgentLoopLimits(options);
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }

  // Mount the live UI immediately with a loading state
  const uiProps: LiveUIProps = {
    checks: [],
    loading: true,
  };
  const { rerender, unmount: unmountUI } = await mountProgressUI(
    uiProps,
    options,
  );

  // Step 1: Compute diff
  const diffContext = computeDiffContext(options.base);

  if (!diffContext.diff.trim() && diffContext.changedFiles.length === 0) {
    unmountUI();
    exitWithoutChecks(
      diffContext,
      options,
      "No changes detected. Make some changes or specify a different base branch with --base.",
    );
  }

  // Update UI with diff info (still loading reviews)
  uiProps.baseBranch = diffContext.baseBranch;
  uiProps.changedFileCount = diffContext.changedFiles.length;
  rerender();

  // Step 2: Resolve reviews
  const found = await resolveReviews(options.reviewAgents);

  if (found.length === 0) {
    unmountUI();
    exitWithoutChecks(
      diffContext,
      options,
      "\nNo reviews found. To add reviews:\n",
      chalk.dim(
        "  1. Create .claude/checks/my-review.md (or .continue/checks/my-review.md) with agent instructions\n",
      ) +
        chalk.dim(
          "  2. Or specify an agent: cn review --review-agents org/agent-name\n",
        ),
    );
  }

  // A check with paths runs only when a changed file matches them
  const reviews = applicableReviews(found, diffContext.changedFiles);
  if (reviews.length === 0) {
    unmountUI();
    exitWithoutChecks(
      diffContext,
      options,
      "\nNo review applies: no changed file matches the paths of any check.",
    );
  }

  // Build mutable state for the live UI and stop loading
  const reviewStates: ReviewState[] = reviews.map((c) => ({
    name: c.name,
    status: "pending" as const,
  }));
  uiProps.checks = reviewStates;
  uiProps.loading = false;
  rerender();

  // Step 3: Create worktrees and run reviews
  const results: ReviewResult[] = [];

  const runSingleReview = async (
    resolvedReview: (typeof reviews)[number],
    i: number,
  ): Promise<ReviewResult> => {
    const startTime = Date.now();
    let worktreePath: string | null = null;

    try {
      // Mark as running
      reviewStates[i].status = "running";
      reviewStates[i].startTime = Date.now();
      rerender();

      worktreePath = await createWorktree(i);

      const workerResult = await runReviewInWorker(
        resolvedReview.source,
        worktreePath,
        diffContext,
        options,
      );

      // A read-only check fails on its verdict, a fixing one on its patch
      const status = workerResult.error
        ? ("error" as const)
        : workerResult.verdict
          ? workerResult.verdict.verdict === "FAIL"
            ? ("fail" as const)
            : ("pass" as const)
          : workerResult.patch.trim()
            ? ("fail" as const)
            : ("pass" as const);

      const duration = (Date.now() - startTime) / 1000;

      // Mark as complete
      reviewStates[i].status = status;
      reviewStates[i].duration = duration;
      rerender();

      return {
        agent: resolvedReview.source,
        name: resolvedReview.name,
        status,
        patch: workerResult.patch,
        output: workerResult.agentOutput,
        duration,
        error: workerResult.error,
        ...(workerResult.limitReached && {
          limitReached: workerResult.limitReached,
        }),
        ...(workerResult.verdict && { verdict: workerResult.verdict }),
      };
    } catch (e: any) {
      const duration = (Date.now() - startTime) / 1000;

      // Mark as error
      reviewStates[i].status = "error";
      reviewStates[i].duration = duration;
      rerender();

      return {
        agent: resolvedReview.source,
        name: resolvedReview.name,
        status: "error" as const,
        patch: "",
        output: "",
        duration,
        error: e.message || String(e),
      };
    } finally {
      if (worktreePath) {
        await cleanupWorktree(worktreePath);
      }
    }
  };

  if (options.failFast) {
    for (let i = 0; i < reviews.length; i++) {
      const result = await runSingleReview(reviews[i], i);
      results.push(result);
      if (result.status === "fail" || result.status === "error") {
        break;
      }
    }
  } else {
    const settled = await Promise.allSettled(
      reviews.map((resolvedReview, i) => runSingleReview(resolvedReview, i)),
    );
    for (const result of settled) {
      if (result.status === "fulfilled") {
        results.push(result.value);
      }
    }
  }

  unmountUI();
  outputResultsAndExit(results, diffContext, options);
}
