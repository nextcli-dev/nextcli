import { describe, expect, it } from "vitest";

import { rankFileSearchResults } from "./fileSearchRanking";

// The ranking cases for whole queries go through the file index in
// indexing/workspaceFileIndex.vitest.ts; these pin the tie-breaks
describe("rankFileSearchResults", () => {
  it("orders fuzzy-only matches by score, not by name length", () => {
    const results = rankFileSearchResults(
      [
        { id: "a", title: "ca.ts", description: "core/util/ca.ts", score: 1 },
        {
          id: "b",
          title: "longerName.ts",
          description: "src/longerName.ts",
          score: 5,
        },
      ],
      "zzz",
      new Set(),
    );
    expect(results.map((r) => r.title)).toEqual(["longerName.ts", "ca.ts"]);
  });

  it("orders name matches by name length before score", () => {
    const results = rankFileSearchResults(
      [
        {
          id: "a",
          title: "agentFilesHelper.ts",
          description: "src/agentFilesHelper.ts",
          score: 10,
        },
        { id: "b", title: "agents.md", description: "agents.md", score: 1 },
      ],
      "agent",
      new Set(),
    );
    expect(results.map((r) => r.title)).toEqual([
      "agents.md",
      "agentFilesHelper.ts",
    ]);
  });

  it("ranks other providers' items by name too when they're mixed with files", () => {
    const results = rankFileSearchResults(
      [
        {
          id: "file:///repo/docs/overview.md",
          title: "overview.md",
          description: "docs/overview.md",
          score: 0,
        },
        {
          id: "folder:docs",
          title: "docs",
          description: "docs",
          score: 12,
        },
      ],
      "docs",
      new Set(),
    );
    expect(results.map((r) => r.title)).toEqual(["docs", "overview.md"]);
  });

  it("returns nothing to rank for an empty list", () => {
    expect(rankFileSearchResults([], "agents", new Set())).toEqual([]);
  });
});
