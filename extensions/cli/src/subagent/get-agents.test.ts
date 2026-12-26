import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { AssistantUnrolled, ModelConfig } from "@nextcli/config-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLlmApi } from "../config.js";
import { setProjectConfigDir } from "../projectConfigDir.js";
import type { ModelServiceState } from "../services/types.js";

import { listSubagents } from "./get-agents.js";

vi.mock("../config.js");

const configModel = (
  name: string,
  fields: Partial<ModelConfig> = {},
): ModelConfig =>
  ({
    name,
    provider: "openai",
    model: "gpt-4",
    roles: ["chat"],
    ...fields,
  }) as ModelConfig;

const subagentModel = (name: string, prompt: string) =>
  configModel(name, {
    roles: ["subagent"],
    chatOptions: { baseSystemMessage: prompt },
  });

describe("listSubagents", () => {
  let root: string;
  let project: string;
  let home: string;
  let warn: ReturnType<typeof vi.spyOn>;
  const session = configModel("session");
  const sessionApi = { session: true };

  const state = (models: ModelConfig[] = []): ModelServiceState =>
    ({
      model: session,
      llmApi: sessionApi,
      assistant: { name: "a", version: "1", models: [session, ...models] },
      authConfig: null,
    }) as unknown as ModelServiceState & { assistant: AssistantUnrolled };

  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const agentFile = (description: string, extra = "") =>
    `---\ndescription: ${description}\n${extra}---\nYou help.\n`;
  const listed = (models?: ModelConfig[]) =>
    listSubagents(state(models)).map(({ definition }) => [
      definition.name,
      definition.description,
    ]);
  const warnings = () => warn.mock.calls.map(([message]) => String(message));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cn-subagents-"));
    project = path.join(root, "project");
    home = path.join(root, "home");
    fs.mkdirSync(project);
    fs.mkdirSync(home);
    // A cn review worker's project config is the base commit's snapshot, not
    // the working directory
    setProjectConfigDir(project);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(createLlmApi).mockImplementation(
      (model) => ({ client: model.name }) as never,
    );
  });

  afterEach(() => {
    setProjectConfigDir(undefined);
    vi.unstubAllEnvs();
    warn.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads the project's agents first, then config.yaml, sorted by name", () => {
    write(path.join(project, ".claude/agents/reader.md"), agentFile("Mine"));
    // Not read: config.yaml defines subagents
    write(path.join(home, ".claude/agents/helper.md"), agentFile("Helps"));

    expect(
      listed([
        subagentModel("reader", "Configured reader"),
        subagentModel("auditor", "Audits code.\nThoroughly."),
      ]),
    ).toEqual([
      ["auditor", "Audits code."],
      ["reader", "Mine"],
    ]);
    expect(warnings()).toEqual([
      expect.stringContaining(
        `config.yaml: skipped: subagent "reader" is already defined in ${path.join(project, ".claude", "agents", "reader.md")}`,
      ),
    ]);
  });

  it("reads ~/.claude/agents, then ~/.cursor/agents, when config.yaml has no subagents", () => {
    write(path.join(home, ".claude/agents/helper.md"), agentFile("Claude's"));
    write(path.join(home, ".cursor/agents/helper.md"), agentFile("Cursor's"));
    write(
      path.join(home, ".cursor/agents/verifier.md"),
      agentFile("Verifies", "readonly: true\n"),
    );

    expect(listed()).toEqual([
      ["helper", "Claude's"],
      ["verifier", "Verifies"],
    ]);
    expect(warnings()).toHaveLength(1);
    expect(
      listSubagents(state()).find((s) => s.definition.name === "verifier")
        ?.definition.readonly,
    ).toBe(true);
  });

  it("runs a definition on the configured model it names, or on the session's", () => {
    write(
      path.join(project, ".claude/agents/fast.md"),
      agentFile("Fast", "model: quick\n"),
    );
    write(
      path.join(project, ".claude/agents/aliased.md"),
      agentFile("Aliased", "model: sonnet\n"),
    );
    write(path.join(project, ".claude/agents/plain.md"), agentFile("Plain"));
    const quick = configModel("quick");

    const agentOf = (name: string) =>
      listSubagents(state([quick])).find((s) => s.definition.name === name)
        ?.agent;

    expect(agentOf("fast")).toMatchObject({
      model: quick,
      llmApi: { client: "quick" },
    });
    expect(agentOf("plain")).toMatchObject({
      model: session,
      llmApi: sessionApi,
    });
    expect(agentOf("aliased")).toMatchObject({
      model: session,
      llmApi: sessionApi,
    });
    // Listed three times above, warned once
    expect(warnings()).toEqual([
      `Warning: ${path.join(project, ".claude", "agents", "aliased.md")}: model sonnet isn't a model in your config; the subagent uses the session's model`,
    ]);
  });

  it("warns about a file once while it is unchanged, and again once it changes", () => {
    const file = path.join(project, ".claude/agents/reader.md");
    write(file, agentFile("Reads", "tools: Read, WebSearch\n"));

    listSubagents(state());
    listSubagents(state());
    expect(warnings()).toEqual([
      expect.stringContaining(
        "tools a subagent can't have, left out: WebSearch",
      ),
    ]);

    write(file, agentFile("Reads", "tools: Read, NotebookEdit\n"));
    listSubagents(state());
    expect(warnings()).toHaveLength(2);
    expect(warnings()[1]).toContain("left out: NotebookEdit");
  });

  it("skips a file whose frontmatter isn't valid YAML, parsing it once", () => {
    write(
      path.join(project, ".claude/agents/broken.md"),
      "---\ndescription: [unclosed\n---\nBody\n",
    );
    write(path.join(project, ".claude/agents/fine.md"), agentFile("Fine"));

    expect(listed()).toEqual([["fine", "Fine"]]);
    // The tools are built for every request
    expect(listed()).toEqual([["fine", "Fine"]]);
    expect(warnings()).toContainEqual(
      expect.stringContaining("broken.md: skipped: no description"),
    );
    // parseMarkdownRule's own warning, not repeated for each request
    expect(
      warnings().filter((message) => message.includes("frontmatter:")),
    ).toHaveLength(1);
  });

  it("lists nothing without agent files or subagent models", () => {
    expect(listSubagents(state())).toEqual([]);
  });
});
