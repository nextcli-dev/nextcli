import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import {
  formatSubagentResult,
  subagentReports,
  subagentsLost,
  subagentsStillRunning,
  SubagentStatus,
  subagentStarted,
} from "@nextcli/subagent";
import { describe, expect, it } from "vitest";

import { lostSubagents } from "./lost.js";

const subagent = (number: number) => ({
  id: `subagent_${number}`,
  name: "reader",
  task: `Read ${number}`,
});
const user = (content: string): ChatHistoryItem => ({
  message: { role: "user", content },
  contextItems: [],
});
const step = (
  name: string,
  parsedArgs: object,
  content: string,
  status: "done" | "errored" = "done",
): ChatHistoryItem => ({
  message: { role: "assistant", content: "" },
  contextItems: [],
  toolCallStates: [
    {
      toolCallId: "call_1",
      toolCall: {
        id: "call_1",
        type: "function",
        function: { name, arguments: "" },
      },
      status,
      parsedArgs,
      output: [{ name: "", description: "", content }],
    },
  ],
});
const started = (number: number) =>
  step(
    "Subagent",
    { subagent_name: "reader", description: `Read ${number}` },
    subagentStarted(subagent(number)),
  );
const report = (number: number) =>
  formatSubagentResult({
    name: "reader",
    background: subagent(number),
    status: SubagentStatus.Completed,
    report: "Done",
  });
const lostIn = (history: ChatHistoryItem[], expected = [0].map(subagent)) =>
  lostSubagents(history, expected).lost;

describe("lostSubagents", () => {
  it("finds the ones that started and didn't report", () => {
    const history = [
      user("Go"),
      started(1),
      started(2),
      started(12),
      user(subagentReports([report(1), report(12)])),
    ];

    expect(lostSubagents(history, [])).toEqual({
      lost: [subagent(2)],
      lastId: 12,
    });
  });

  it("leaves out the ones that run or whose report is yet to be read", () => {
    expect(lostIn([started(1), started(2)], [subagent(2)])).toEqual([
      subagent(1),
    ]);
  });

  it("counts a report that StopSubagent returned, and only that", () => {
    const stop = (status: "done" | "errored", output: string) =>
      step("StopSubagent", { id: "subagent_1" }, output, status);

    expect(lostIn([started(1), stop("done", report(1))])).toEqual([]);
    expect(lostIn([started(1), stop("errored", "Error")])).toEqual([
      subagent(1),
    ]);
  });

  it("knows the ones a compaction left only in its list", () => {
    const listed = user(subagentsStillRunning([subagent(1), subagent(2)]));

    expect(lostIn([listed, user(report(2))])).toEqual([subagent(1)]);
  });

  it("says it once", () => {
    const history = [started(1), user(subagentsLost([subagent(1)]))];

    expect(lostSubagents(history, [])).toEqual({ lost: [], lastId: 1 });
  });

  it("takes no id from what a person or another tool quotes", () => {
    const quoted = subagentStarted(subagent(7));

    expect(lostSubagents([user(quoted), step("Bash", {}, quoted)], [])).toEqual(
      { lost: [], lastId: 0 },
    );
  });
});
