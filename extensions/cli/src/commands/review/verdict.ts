/**
 * The verdict a read-only check answers with (cn review --readonly). The
 * schema and the parsing follow nextcli-checks (scripts/answer-format.md and
 * parse_verdict in scripts/checks.py), so a check reads the same in both.
 */

export interface VerdictFinding {
  file: string;
  /** A line in the new version of the file; absent for the whole file */
  line?: number;
  title: string;
  /** Markdown */
  details: string;
}

export interface Verdict {
  verdict: "PASS" | "FAIL";
  summary: string;
  /** False when the check stopped before it looked at every changed file */
  complete: boolean;
  findings: VerdictFinding[];
}

/** The answer format, for the read-only review prompt */
export const VERDICT_FORMAT = `## Answer
Give your final answer as valid JSON with this exact schema and no other text:
{
  "verdict": "PASS" or "FAIL",
  "summary": "one or two sentences on the result",
  "complete": true,
  "findings": [
    {
      "file": "path/to/file.ext",
      "line": 12,
      "title": "short title of the problem",
      "details": "markdown: what is wrong and why it matters. Show the problem and a fix in fenced code blocks when that helps."
    }
  ]
}
Rules for the answer:
- Use exactly these keys: "verdict", "summary", "complete" and "findings", and in each finding "file", "line", "title" and "details". An answer without "verdict" is discarded.
- "file" is the path from the repository root. "line" is a line number in the new version of the file; leave it out if the finding is about the whole file.
- FAIL if a changed line breaks one of your review rules, PASS otherwise. A PASS verdict must have an empty findings array.
- List the most important findings first.
- Set "complete" to false if you stopped before the remaining changed files, and say in "summary" what you did not check.`;

/** The last valid verdict object in the answer, or undefined */
export function parseVerdict(answer: string): Verdict | undefined {
  const text = stripFences(answer);
  let found: Verdict | undefined;
  for (const candidate of [...balancedObjects(text), parseJson(text)]) {
    found = normalizeVerdict(candidate) ?? found;
  }
  return found;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** An answer wrapped in one ```json fence */
function stripFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) {
    return trimmed;
  }
  return trimmed
    .replace(/^```[a-zA-Z]*\s*\n?/, "")
    .replace(/\n?```\s*$/, "")
    .trim();
}

/** Each top-level `{...}` in the text that parses as JSON, in order */
function balancedObjects(text: string): unknown[] {
  const found: unknown[] = [];
  let startAt = 0;
  for (;;) {
    const start = text.indexOf("{", startAt);
    if (start < 0) {
      return found;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }
      if (char === '"') {
        inString = true;
      } else if (char === "{") {
        depth++;
      } else if (char === "}" && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) {
      return found;
    }
    const parsed = parseJson(text.slice(start, end + 1));
    if (parsed !== undefined) {
      found.push(parsed);
    }
    startAt = end + 1;
  }
}

function normalizeVerdict(value: unknown): Verdict | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  // Models often write "pass" or "Fail"
  const verdict =
    typeof value.verdict === "string" ? value.verdict.trim().toUpperCase() : "";
  if (verdict !== "PASS" && verdict !== "FAIL") {
    return undefined;
  }
  const findingsIn = value.findings ?? [];
  if (!Array.isArray(findingsIn)) {
    return undefined;
  }
  const findings =
    verdict === "PASS"
      ? []
      : findingsIn
          .map(normalizeFinding)
          .filter((f): f is VerdictFinding => f !== undefined);
  const summary =
    typeof value.summary === "string" && value.summary.trim()
      ? value.summary.trim()
      : "No summary given";
  return {
    verdict,
    summary,
    complete: value.complete !== false,
    findings,
  };
}

function normalizeFinding(value: unknown): VerdictFinding | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const file = typeof value.file === "string" ? value.file.trim() : "";
  if (!file) {
    return undefined;
  }
  const line = Number(value.line);
  const details = typeof value.details === "string" ? value.details.trim() : "";
  const title =
    typeof value.title === "string" && value.title.trim()
      ? value.title.trim()
      : "Finding";
  return {
    file,
    ...(Number.isInteger(line) && line > 0 ? { line } : {}),
    title,
    details,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
