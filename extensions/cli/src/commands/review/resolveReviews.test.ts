import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applicableReviews, resolveReviews } from "./resolveReviews.js";

describe("resolveReviews local discovery", () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "cn-review-"));
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function writeFiles(files: Record<string, string>) {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), content);
    }
  }

  it("keeps the first copy of each Markdown filename across check directories", async () => {
    writeFiles({
      ".continue/agents/a.md": "Agent",
      ".continue/checks/a.md": "Duplicate",
      ".continue/checks/b.md": "Continue check",
      ".checks/b.md": "Duplicate",
      ".checks/c.md": "Project check",
      ".claude/checks/c.md": "Duplicate",
      ".claude/checks/d.md": "Claude check",
    });

    const reviews = await resolveReviews(undefined, repo);
    expect(reviews.map((r) => r.source)).toEqual([
      path.join(repo, ".continue/agents/a.md"),
      path.join(repo, ".continue/checks/b.md"),
      path.join(repo, ".checks/c.md"),
      path.join(repo, ".claude/checks/d.md"),
    ]);
  });

  it("ignores non-Markdown files, nested checks and Claude Code subagents", async () => {
    writeFiles({
      ".checks/notes.txt": "Notes",
      ".checks/nested/other.md": "Nested",
      ".claude/agents/code-reviewer.md": "Subagent",
    });
    expect(await resolveReviews(undefined, repo)).toEqual([]);
  });

  it("continues discovery when a check directory cannot be read", async () => {
    writeFiles({
      ".checks": "Not a directory",
      ".claude/checks/stale-comments.md": "Find stale comments.",
    });

    expect(await resolveReviews(undefined, repo)).toEqual([
      {
        name: "stale comments",
        source: path.join(repo, ".claude/checks/stale-comments.md"),
        sourceType: "local",
      },
    ]);
  });

  const securityReview =
    '---\nname: Security Review\npaths:\n  - "core/**"\n  - "extensions/**"\n---\n\nFlag secrets in the changed lines.';

  it("uses the winning check's name and paths, without falling back on a mismatch", async () => {
    writeFiles({
      ".checks/security-review.md": securityReview,
      ".claude/checks/security-review.md": "Unscoped duplicate",
      ".claude/checks/review.md": "Review the changed lines.",
    });
    const reviews = await resolveReviews(undefined, repo);
    expect(reviews[0].paths).toEqual(["core/**", "extensions/**"]);

    // A docs-only change: the scoped check doesn't run, the unscoped one does
    expect(
      applicableReviews(reviews, ["docs/rules.mdx"]).map((r) => r.name),
    ).toEqual(["review"]);
    expect(
      applicableReviews(reviews, ["docs/rules.mdx", "core/llm/index.ts"]).map(
        (r) => r.name,
      ),
    ).toEqual(["Security Review", "review"]);
  });

  it("matches a relative pattern at any depth, as nextcli-checks does", async () => {
    writeFiles({
      ".claude/checks/setup.md":
        "---\npaths:\n  - .nvmrc\n---\n\nCheck the setup.",
    });
    const reviews = await resolveReviews(undefined, repo);

    expect(applicableReviews(reviews, ["extensions/cli/.nvmrc"])).toHaveLength(
      1,
    );
  });

  it("runs only explicit --review-agents regardless of their paths", async () => {
    const agent = path.join(repo, ".checks/security-review.md");
    writeFiles({
      ".checks/security-review.md": securityReview,
      ".checks/other.md": "Another check",
    });

    const reviews = await resolveReviews([agent], repo);
    expect(
      applicableReviews(reviews, ["docs/rules.mdx"]).map((r) => r.source),
    ).toEqual([agent]);
  });
});
