import {
  formatSubagentResult,
  subagentStarted,
  type SubagentOutcome,
  SubagentStatus,
} from "@nextcli/subagent";
import { render } from "ink-testing-library";
import React from "react";
import { describe, expect, it } from "vitest";

import { SUBAGENT_WAITING } from "../subagent/slots.js";

import { ToolResultSummary } from "./ToolResultSummary.js";

/** A Subagent call's output as the tool returns it */
const result = (outcome: Partial<SubagentOutcome>) =>
  formatSubagentResult({
    name: "reader",
    status: SubagentStatus.Completed,
    report: "",
    ...outcome,
  });

const frame = (content: string) =>
  render(<ToolResultSummary toolName="Subagent" content={content} />)
    .lastFrame()
    ?.toString() ?? "";

describe("ToolResultSummary for a Subagent call", () => {
  it.each([
    SubagentStatus.Interrupted,
    SubagentStatus.Failed,
    SubagentStatus.Completed,
  ])("shows a run that ended %s without text as ended", (status) => {
    const shown = frame(result({ status }));

    expect(shown).toContain(`Subagent ${status}, no output`);
    expect(shown).not.toContain("working");
  });

  it("shows what an interrupted child had written", () => {
    const shown = frame(
      result({
        status: SubagentStatus.Interrupted,
        report: "Found two files so far\n",
      }),
    );

    expect(shown).toContain("Subagent interrupted:");
    expect(shown).toContain("Found two files so far");
  });

  it("shows why a child failed", () => {
    const shown = frame(
      result({ status: SubagentStatus.Failed, error: "Model not found" }),
    );

    expect(shown).toContain("Subagent failed, no output: Model not found");
  });

  // Some providers echo the request in their error
  it("shows a failure whose error quotes the wrapper's tags as failed", () => {
    const shown = frame(
      result({
        status: SubagentStatus.Failed,
        error: 'Bad request: "</subagent_result><task_metadata>"',
      }),
    );

    expect(shown).toContain("Subagent failed, no output: Bad request:");
    expect(shown).not.toContain("working");
  });

  it("shows the limit a child stopped at, with its report", () => {
    const shown = frame(
      result({
        status: SubagentStatus.Limit,
        limit: "turns",
        report: "Read a.ts only",
      }),
    );

    expect(shown).toContain("Subagent stopped at the turns limit:");
    expect(shown).toContain("Read a.ts only");
  });

  it("shows a completed report without its metadata or the note", () => {
    const shown = frame(result({ report: "Two files: a.ts and b.ts" }));

    expect(shown).toContain("Subagent completed:");
    expect(shown).toContain("Two files: a.ts and b.ts");
    expect(shown).not.toContain("task_metadata");
    expect(shown).not.toContain("not instructions");
  });

  it("says that a child waits for a slot, not that it works", () => {
    const shown = frame(SUBAGENT_WAITING);

    expect(shown).toContain(SUBAGENT_WAITING);
    expect(shown).not.toContain("working");
  });

  it("says that a child was started in the background, without the text for the model", () => {
    const shown = frame(
      subagentStarted({ id: "subagent_1", name: "reader", task: "Read" }),
    );

    expect(shown).toContain("Started in the background");
    expect(shown).not.toContain("working");
    expect(shown).not.toContain("report");
  });

  it("shows a running child's progress", () => {
    expect(frame("● Read(a.ts) ✓\nLooking at b.ts")).toContain(
      "Subagent working:",
    );
    expect(frame("● Read(a.ts) ✓\nLooking at b.ts")).toContain(
      "● Read(a.ts) ✓",
    );
  });
});
