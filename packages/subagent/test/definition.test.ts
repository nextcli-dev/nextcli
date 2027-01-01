import { describe, expect, it } from "vitest";

import {
  parseSubagentFile,
  resolveSubagents,
  subagentFromConfigModel,
  type SubagentDefinition,
} from "../src/index.js";

const parse = (frontmatter: Record<string, unknown>, body = "Do the task.") =>
  parseSubagentFile({ path: ".claude/agents/reader.md", frontmatter, body });

describe("parseSubagentFile", () => {
  it("reads a Claude Code file with a comma-separated tool list", () => {
    const { definition, warnings } = parse(
      {
        name: "code-reviewer",
        description: "Reviews code for bugs",
        tools: "Read, Grep, Glob, Bash",
        model: "inherit",
        maxTurns: 5,
      },
      "\nYou review code.\n",
    );

    expect(warnings).toEqual([]);
    expect(definition).toEqual({
      name: "code-reviewer",
      description: "Reviews code for bugs",
      prompt: "You review code.",
      model: undefined,
      readonly: false,
      tools: ["Read", "Search", "List", "Bash"],
      disallowedTools: [],
      maxTurns: 5,
      background: false,
      source: ".claude/agents/reader.md",
    });
  });

  it.each(["background", "is_background"])(
    "always runs a subagent with %s: true in the background",
    (key) => {
      const define = (value: unknown) =>
        parse({ description: "Watches the build", [key]: value });

      expect(define(true).definition?.background).toBe(true);
      expect(define(true).notes).toEqual([]);
      expect(define(false).definition?.background).toBe(false);
    },
  );

  it("reads a tool list written as YAML, and maps Edit to both edit tools", () => {
    const { definition } = parse({
      description: "Edits",
      tools: ["Edit", "MultiEdit", "WebFetch", "TodoWrite"],
    });

    expect(definition?.tools).toEqual([
      "Edit",
      "MultiEdit",
      "Fetch",
      "Checklist",
    ]);
  });

  it("reads a Cursor file: the name from the file, readonly", () => {
    const { definition, warnings } = parseSubagentFile({
      path: "/home/me/.cursor/agents/verifier.md",
      frontmatter: { description: "Checks the work", readonly: true },
      body: "Verify.",
    });

    expect(warnings).toEqual([]);
    expect(definition).toMatchObject({
      name: "verifier",
      readonly: true,
      tools: undefined,
    });
  });

  it("makes a plan-mode definition read-only and never applies a wider mode", () => {
    expect(
      parse({ description: "x", permissionMode: "plan" }).definition?.readonly,
    ).toBe(true);

    const { definition, warnings } = parse({
      description: "x",
      permissionMode: "bypassPermissions",
    });
    expect(definition?.readonly).toBe(false);
    expect(warnings).toEqual([
      ".claude/agents/reader.md: permissionMode bypassPermissions is not applied; the subagent runs under the session's permissions",
    ]);
  });

  it("leaves out a tool cn doesn't have, or one with an argument pattern, with one warning", () => {
    const { definition, warnings } = parse({
      description: "x",
      tools: "Read, WebSearch, Bash(git *), AskUserQuestion",
    });

    expect(definition?.tools).toEqual(["Read"]);
    expect(warnings).toEqual([
      ".claude/agents/reader.md: tools a subagent can't have, left out: WebSearch, Bash(git *), AskUserQuestion",
    ]);
  });

  it("denies the whole tool for an argument pattern in disallowedTools", () => {
    const { definition, warnings } = parse({
      description: "x",
      disallowedTools: ["Bash(rm *)", "Write", "WebSearch"],
    });

    expect(definition?.disallowedTools).toEqual(["Bash", "Write"]);
    expect(warnings).toEqual([
      ".claude/agents/reader.md: disallowedTools: Bash(rm *) denies all of Bash; argument patterns aren't supported",
    ]);
  });

  it("keeps a model name for the caller to resolve", () => {
    expect(parse({ description: "x", model: "sonnet" }).definition?.model).toBe(
      "sonnet",
    );
  });

  it("lists the first line of the description, cut to 200 characters", () => {
    const long = "x".repeat(250);
    expect(
      parse({ description: "Use it to review.\n<example>...</example>" })
        .definition?.description,
    ).toBe("Use it to review.");
    expect(parse({ description: long }).definition?.description).toBe(
      `${"x".repeat(199)}…`,
    );
  });

  it.each([
    [{}, "no description in its frontmatter"],
    [{ name: "a:b", description: "x" }, "its name must be text"],
    [{ name: "-x", description: "x" }, "its name must be text"],
    [{ description: "x", tools: 3 }, "tools must be a comma-separated string"],
    [{ description: "x", tools: "Read, Agent(worker)" }, "tools lists Agent"],
    [{ description: "x", tools: ["Task"] }, "tools lists Task"],
    [{ description: "x", isolation: "worktree" }, "NextCLI doesn't run"],
  ])("skips a file it can't apply as written: %j", (frontmatter, reason) => {
    const { definition, warnings } = parse(frontmatter);

    expect(definition).toBeUndefined();
    expect(warnings).toEqual([
      expect.stringContaining(`.claude/agents/reader.md: skipped: ${reason}`),
    ]);
  });

  it("notes the keys it doesn't apply, without a warning", () => {
    const { definition, warnings, notes } = parse({
      description: "x",
      hooks: { PreToolUse: [] },
      colour: "red",
    });

    expect(definition).toBeDefined();
    expect(warnings).toEqual([]);
    expect(notes).toEqual([
      ".claude/agents/reader.md: hooks is not applied",
      ".claude/agents/reader.md: unknown key colour",
    ]);
  });

  it("ignores a bad maxTurns with a warning", () => {
    const { definition, warnings } = parse({ description: "x", maxTurns: 0 });

    expect(definition?.maxTurns).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });
});

describe("resolveSubagents", () => {
  const define = (name: string, source: string): SubagentDefinition => ({
    ...subagentFromConfigModel({ name, baseSystemMessage: "Helps" }),
    source,
  });

  it("keeps the earlier source on a name clash, with a warning, and sorts by name", () => {
    const { subagents, warnings } = resolveSubagents([
      [define("writer", "project/writer.md"), define("reader", "project/r.md")],
      [define("reader", "config.yaml"), define("auditor", "config.yaml")],
    ]);

    expect(subagents.map((s) => [s.name, s.source])).toEqual([
      ["auditor", "config.yaml"],
      ["reader", "project/r.md"],
      ["writer", "project/writer.md"],
    ]);
    expect(warnings).toEqual([
      'config.yaml: skipped: subagent "reader" is already defined in project/r.md',
    ]);
  });
});

describe("subagentFromConfigModel", () => {
  it("runs on its own model, lists its first line and keeps its whole prompt", () => {
    expect(
      subagentFromConfigModel({
        name: "reader",
        baseSystemMessage: "Reads files.\nNever edits them.",
      }),
    ).toMatchObject({
      name: "reader",
      model: "reader",
      description: "Reads files.",
      prompt: "Reads files.\nNever edits them.",
      readonly: false,
    });
  });
});
