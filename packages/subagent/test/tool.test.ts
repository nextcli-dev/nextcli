import { describe, expect, it } from "vitest";

import {
  CLI_STOP_SUBAGENT_TOOL_NAME,
  CLI_SUBAGENT_TOOL_NAME,
  SUBAGENT_CHILD_EXCLUDED_TOOLS,
  SUBAGENT_TOOL_PARAMETERS,
  subagentNameDescription,
  subagentToolDescription,
} from "../src/index.js";

describe("the Subagent tool", () => {
  it("lists each subagent with its description", () => {
    expect(
      subagentToolDescription([
        { name: "reader", description: "Reads files" },
        { name: "writer", description: "Writes them" },
      ]),
    ).toBe(
      [
        "Launch a specialized subagent to handle a specific task.",
        "",
        "Here are the available subagents:",
        "  - reader: Reads files",
        "  - writer: Writes them",
        "",
      ].join("\n"),
    );
  });

  it("says how to run several at once, unless they run one by one", () => {
    const agents = [{ name: "reader", description: "Reads files" }];

    expect(subagentToolDescription(agents, 4)).toContain(
      "call this tool several times in one response: up to 4 subagents run at once",
    );
    expect(subagentToolDescription(agents, 1)).toBe(
      subagentToolDescription(agents),
    );
  });

  it("says when to use the background only where the run offers it", () => {
    const agents = [
      { name: "reader", description: "Reads files" },
      { name: "watcher", description: "Watches", background: true },
    ];

    const offered = subagentToolDescription(agents, 4, true);
    expect(offered).toContain("Set background to true only when");
    expect(offered).toContain("- reader: Reads files\n");
    expect(offered).toContain(
      "- watcher: Watches (always runs in the background)",
    );
    expect(subagentToolDescription(agents, 4)).not.toContain("background");
  });

  it("names the subagents in the subagent_name parameter", () => {
    expect(subagentNameDescription(["reader", "writer"])).toBe(
      "The type of specialized agent to use for this task. Available agents: reader, writer",
    );
  });

  it("requires every parameter, each with a type", () => {
    const { required, properties } = SUBAGENT_TOOL_PARAMETERS;

    expect(required).toEqual(Object.keys(properties));
    for (const property of Object.values(properties)) {
      expect(property.type).toBe("string");
    }
  });

  it("never gives a subagent another subagent, or lets it stop one", () => {
    expect(SUBAGENT_CHILD_EXCLUDED_TOOLS).toContain(CLI_SUBAGENT_TOOL_NAME);
    expect(SUBAGENT_CHILD_EXCLUDED_TOOLS).toContain(
      CLI_STOP_SUBAGENT_TOOL_NAME,
    );
  });
});
