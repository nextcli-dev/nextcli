import { render } from "ink-testing-library";
import React from "react";
import { describe, expect, it } from "vitest";

import { ToolResultSummary } from "./ToolResultSummary.js";

const result = (answer: string, status: string) =>
  `${answer}<task_metadata>\nstatus: ${status}\n</task_metadata>`;

describe("ToolResultSummary for a Subagent call", () => {
  it.each(["interrupted", "failed", "completed"])(
    "shows a run that ended %s without text as ended",
    (status) => {
      const { lastFrame } = render(
        <ToolResultSummary toolName="Subagent" content={result("", status)} />,
      );

      expect(lastFrame()).toContain(`Subagent ${status}, no output`);
      expect(lastFrame()).not.toContain("executing");
    },
  );

  it("shows what an interrupted child had written", () => {
    const { lastFrame } = render(
      <ToolResultSummary
        toolName="Subagent"
        content={result("Found two files so far\n", "interrupted")}
      />,
    );

    expect(lastFrame()).toContain("Subagent output:");
    expect(lastFrame()).toContain("Found two files so far");
  });
});
