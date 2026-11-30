import chalk from "chalk";

import type { AgentLoopLimitKind } from "../../stream/agentLoopLimits.js";

import type { Verdict } from "./verdict.js";

export interface ReviewResult {
  /** Agent slug or local path */
  agent: string;
  /** Display name */
  name: string;
  /** "pass" if no changes suggested, "fail" if changes suggested, "error" if agent errored */
  status: "pass" | "fail" | "error";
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
  return renderTextReport(results, options);
}

function renderJsonReport(
  results: ReviewResult[],
  options: RenderOptions,
): string {
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const errored = results.filter((r) => r.status === "error").length;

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
      },
      ...(options.message ? { message: options.message } : {}),
    },
    null,
    2,
  );
}

function renderTextReport(
  results: ReviewResult[],
  _options: RenderOptions,
): string {
  const isTTY = process.stdout.isTTY;
  const lines: string[] = [];

  const failedResults = results.filter(
    (r) => r.status === "fail" || r.status === "error",
  );

  // On a terminal the live table already shows each check. Elsewhere (CI, a
  // pipe) this is the only place a passing check is named.
  if (!isTTY) {
    for (const result of results) {
      const mark = result.status === "pass" ? "✓" : "✗";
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

  if (failedResults.length > 0) {
    lines.push("---");
    const summary = `**${failedResults.length} of ${results.length} reviews failed.**`;
    lines.push(isTTY ? chalk.red(summary) : summary);
  } else {
    const summary = `**${results.length} of ${results.length} reviews passed.**`;
    lines.push(isTTY ? chalk.green(summary) : summary);
  }

  // Off a terminal the per-check lines above already say so
  if (isTTY) {
    for (const result of results.filter((r) => r.limitReached)) {
      lines.push(
        chalk.yellow(
          `${result.name} stopped at ${LIMIT_FLAGS[result.limitReached!]}, so its review may be incomplete.`,
        ),
      );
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
