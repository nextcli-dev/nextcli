import chalk from "chalk";

import type { AgentLoopLimitKind } from "../../stream/agentLoopLimits.js";

import type { Verdict } from "./verdict.js";

export interface ReviewResult {
  /** Agent slug or local path */
  agent: string;
  /** Display name */
  name: string;
  /**
   * "fail" when the check suggested changes or answered FAIL, "error" when
   * its agent errored, "incomplete" when it found nothing but stopped at a
   * --max-* limit or said it didn't look at every changed file, "pass"
   * otherwise
   */
  status: "pass" | "fail" | "error" | "incomplete";
  /** Unified diff patch of agent's suggested changes */
  patch: string;
  /** Agent's text output (explanation/rationale) */
  output: string;
  /** Duration in seconds */
  duration: number;
  /** Error message if status is "error" */
  error?: string;
  /** The --max-* limit that ended the check early, if one did */
  limitReached?: AgentLoopLimitKind;
  /** A read-only check's answer (cn review --readonly) */
  verdict?: Verdict;
}

const STATUS_MARKS: Record<ReviewResult["status"], string> = {
  pass: "✓",
  incomplete: "◐",
  fail: "✗",
  error: "✗",
};

const LIMIT_FLAGS: Record<AgentLoopLimitKind, string> = {
  turns: "--max-turns",
  tokens: "--max-session-tokens",
  cost: "--max-cost",
  time: "--max-time",
};

export interface RenderOptions {
  baseBranch: string;
  changedFileCount: number;
  format: "text" | "json";
  /** Why nothing ran, for a report without results */
  message?: string;
}

/**
 * Render the review results report.
 */
export function renderReport(
  results: ReviewResult[],
  options: RenderOptions,
): string {
  if (options.format === "json") {
    return renderJsonReport(results, options);
  }
  return renderTextReport(results);
}

function renderJsonReport(
  results: ReviewResult[],
  options: RenderOptions,
): string {
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const errored = results.filter((r) => r.status === "error").length;
  const incomplete = results.filter((r) => r.status === "incomplete").length;

  return JSON.stringify(
    {
      reviews: results.map((r) => ({
        agent: r.agent,
        name: r.name,
        status: r.status,
        patch: r.patch,
        output: r.output,
        duration: r.duration,
        ...(r.error ? { error: r.error } : {}),
        ...(r.limitReached ? { limitReached: r.limitReached } : {}),
        ...(r.verdict ? { verdict: r.verdict } : {}),
      })),
      summary: {
        total: results.length,
        passed,
        failed,
        errored,
        incomplete,
      },
      ...(options.message ? { message: options.message } : {}),
    },
    null,
    2,
  );
}

function renderTextReport(results: ReviewResult[]): string {
  const isTTY = process.stdout.isTTY;
  const lines: string[] = [];

  const failedResults = results.filter(
    (r) => r.status === "fail" || r.status === "error",
  );

  // On a terminal the live table already shows each check. Elsewhere (CI, a
  // pipe) this is the only place a passing check is named.
  if (!isTTY) {
    for (const result of results) {
      const mark = STATUS_MARKS[result.status];
      const error = result.status === "error" ? ", error" : "";
      const limit = result.limitReached
        ? `, stopped at ${LIMIT_FLAGS[result.limitReached]}`
        : "";
      const incomplete =
        result.verdict && !result.verdict.complete ? ", incomplete" : "";
      lines.push(
        `${mark} ${result.name} (${result.duration.toFixed(1)}s${error}${limit}${incomplete})`,
      );
    }
    lines.push("");
  }

  // Details only for failures and errors
  for (const result of failedResults) {
    const durationStr = `(${result.duration.toFixed(1)}s)`;

    if (result.status === "error") {
      const header = isTTY
        ? chalk.red(`## ✗ ${result.name}`) + " " + chalk.dim(durationStr)
        : `## ✗ ${result.name} ${durationStr}`;
      lines.push(header);
      lines.push(`Error: ${result.error || "Unknown error"}`);
    } else {
      const header = isTTY
        ? chalk.red(`## ✗ ${result.name}`) + " " + chalk.dim(durationStr)
        : `## ✗ ${result.name} ${durationStr}`;
      lines.push(header);
      lines.push("");

      if (result.verdict) {
        lines.push(...renderVerdict(result.verdict));
      } else if (result.output.trim()) {
        lines.push(result.output.trim());
        lines.push("");
      }

      if (result.patch.trim()) {
        lines.push("### Suggested changes:");
        lines.push("```diff");
        lines.push(result.patch.trim());
        lines.push("```");
      }
    }

    lines.push("");
  }

  const incomplete = results.filter((r) => r.status === "incomplete");
  const passed = results.filter((r) => r.status === "pass").length;
  if (failedResults.length > 0) {
    lines.push("---");
    const summary = `**${failedResults.length} of ${results.length} reviews failed.**`;
    lines.push(isTTY ? chalk.red(summary) : summary);
  } else if (incomplete.length > 0) {
    const summary = `**${passed} of ${results.length} reviews passed; ${incomplete.length} didn't finish.**`;
    lines.push(isTTY ? chalk.yellow(summary) : summary);
  } else {
    const summary = `**${passed} of ${results.length} reviews passed.**`;
    lines.push(isTTY ? chalk.green(summary) : summary);
  }

  // Off a terminal the per-check lines above already say why
  if (isTTY) {
    for (const result of incomplete) {
      const why = result.limitReached
        ? `stopped at ${LIMIT_FLAGS[result.limitReached]}`
        : "stopped before it looked at every changed file";
      lines.push(chalk.yellow(`${result.name} didn't finish: it ${why}.`));
    }
  }

  return lines.join("\n");
}

/** A read-only check's findings, as markdown */
function renderVerdict(verdict: Verdict): string[] {
  const lines = [verdict.summary, ""];
  if (!verdict.complete) {
    lines.push("The check stopped before it looked at every changed file.", "");
  }
  for (const finding of verdict.findings) {
    const where = finding.line
      ? `${finding.file}:${finding.line}`
      : finding.file;
    lines.push(`- \`${where}\` **${finding.title}**`);
    if (finding.details) {
      lines.push(
        ...finding.details.split("\n").map((line) => (line ? `  ${line}` : "")),
      );
    }
  }
  lines.push("");
  return lines;
}
