import type { Command } from "commander";

import { configureAgentLoopLimits } from "../../stream/agentLoopLimits.js";
import type { ReviewOptions } from "../review.js";

/** What --format takes; text is the default */
const REPORT_FORMATS = ["text", "json"];

/**
 * The root options cn review takes. The workers get the ones that scope the
 * run (--config, --org, --rule), restrict them (--readonly, --exclude, --ask)
 * or set their limits (--max-*, --effort), and never one that adds tools or
 * access: they read untrusted code with the closed headless defaults plus the
 * write tools. The --max-* limits apply to each check. --max-subagents isn't
 * one of them: a worker is never offered Subagent.
 */
const REVIEW_ROOT_OPTIONS = new Set([
  "config",
  "org",
  "rule",
  "readonly",
  "exclude",
  "ask",
  // Workers always confine reads to their worktree
  "confineReads",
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

/** The root options review() reads or passes to its workers */
const REVIEW_OPTIONS = [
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
  "format",
] as const satisfies ReadonlyArray<keyof ReviewOptions>;

/** The root options cn review takes, as `cn review --help` lists them */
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
  for (const name of REVIEW_OPTIONS) {
    if (merged[name] === undefined && root[name] !== undefined) {
      Object.assign(merged, { [name]: root[name] });
    }
  }
  return merged;
}

/**
 * Exits with an error for an option value cn review can't use, or options
 * that don't go together, before any worktree is made
 */
export function validateReviewOptions(options: ReviewOptions): void {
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
}
