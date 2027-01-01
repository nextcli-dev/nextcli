import { formatSubagentResult, SubagentStatus } from "@nextcli/subagent";

import {
  keepInBackground,
  showSubagentProgress,
  type SubagentTask,
} from "../subagent/background.js";
import { noSubagentUsage } from "../subagent/usage.js";

/**
 * A background subagent without a model: it reports when it is told to, or
 * with what it "had written" once it is stopped
 */
export function startTestSubagent(given: Partial<SubagentTask> = {}) {
  const task: SubagentTask = {
    name: "reader",
    task: "Read",
    toolCallId: "call_1",
    controller: new AbortController(),
    startedAt: Date.now(),
    progress: "",
    usage: noSubagentUsage(),
    ...given,
  };
  const { promise, resolve } = Promise.withResolvers<string>();
  const end = (status: SubagentStatus, report: string) =>
    resolve(
      formatSubagentResult({
        name: task.name,
        background: started,
        status,
        report,
      }),
    );
  task.controller.signal.addEventListener("abort", () =>
    end(SubagentStatus.Interrupted, "PARTIAL"),
  );
  const started = keepInBackground(task, () => promise);
  return {
    id: started.id,
    controller: task.controller,
    show: (progress: string) => showSubagentProgress(task, progress),
    report: (text = "REPORT", status = SubagentStatus.Completed) =>
      end(status, text),
  };
}
