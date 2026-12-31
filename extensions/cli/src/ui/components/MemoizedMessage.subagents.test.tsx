import type { ChatHistoryItem, ToolStatus } from "@nextcli/chat-contracts";
import { render } from "ink-testing-library";
import React from "react";
import { describe, expect, it } from "vitest";

import { MemoizedMessage } from "./MemoizedMessage.js";

/** Five lines: more than several subagents show, less than one does */
const progress = (name: string) =>
  [1, 2, 3, 4, 5].map((line) => `${name}-${line}`).join("\n");

/** A step whose Subagent calls have these statuses */
function step(calls: Record<string, ToolStatus>): ChatHistoryItem {
  return {
    message: { role: "assistant", content: "" },
    contextItems: [],
    toolCallStates: Object.entries(calls).map(([name, status]) => ({
      toolCallId: name,
      toolCall: {
        id: name,
        type: "function",
        function: { name: "Subagent", arguments: "{}" },
      },
      status,
      parsedArgs: { description: name },
      output: [
        { content: progress(name), name: "Tool Result", description: "" },
      ],
    })),
  };
}

const frame = (item: ChatHistoryItem) =>
  render(<MemoizedMessage item={item} index={0} />).lastFrame() ?? "";

describe("a step's Subagent calls", () => {
  it("show 3 lines each while one of several still runs", () => {
    const shown = frame(step({ first: "calling", second: "done" }));

    for (const name of ["first", "second"]) {
      expect(shown).not.toContain(`${name}-2`);
      expect(shown).toContain(`${name}-3`);
      expect(shown).toContain(`${name}-5`);
    }
    expect(shown).toContain("... +2 lines");
  });

  it("show in full once all are done, and when there is only one", () => {
    const done = frame(step({ first: "done", second: "done" }));
    expect(done).toContain("first-1");
    expect(done).toContain("second-1");

    expect(frame(step({ only: "calling" }))).toContain("only-1");
  });
});
