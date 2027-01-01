import type { ChatHistoryItem } from "@nextcli/chat-contracts";
import { contentText } from "@nextcli/context";
import {
  type BackgroundSubagent,
  CLI_STOP_SUBAGENT_TOOL_NAME,
  CLI_SUBAGENT_TOOL_NAME,
  isSubagentReports,
  isSubagentsLost,
  isSubagentsStillRunning,
  listedSubagents,
  parseSubagentResult,
  splitSubagentReports,
  startedSubagentId,
} from "@nextcli/subagent";

/**
 * The background subagents a conversation still waits for that never report,
 * and the highest number in a subagent's id
 *
 * @param expected the ones that run, or whose report is yet to be taken
 */
export function lostSubagents(
  history: readonly ChatHistoryItem[],
  expected: readonly BackgroundSubagent[],
): { lost: BackgroundSubagent[]; lastId: number } {
  const waitedFor = new Map<string, BackgroundSubagent>();
  let lastId = 0;
  const waitsFor = (subagent: BackgroundSubagent) => {
    waitedFor.set(subagent.id, subagent);
    lastId = Math.max(lastId, Number(/\d+$/.exec(subagent.id)?.[0] ?? 0));
  };
  const hasReport = ({ id }: { id?: string }) => {
    if (id) waitedFor.delete(id);
  };

  for (const { message, toolCallStates } of history) {
    for (const call of toolCallStates ?? []) {
      const { name } = call.toolCall.function;
      if (name === CLI_SUBAGENT_TOOL_NAME) {
        const id = startedSubagentId(call.output?.[0]?.content ?? "");
        if (id) {
          const { subagent_name, description } = call.parsedArgs ?? {};
          waitsFor({
            id,
            name: String(subagent_name),
            task: String(description),
          });
        }
      } else if (
        name === CLI_STOP_SUBAGENT_TOOL_NAME &&
        call.status === "done"
      ) {
        hasReport(call.parsedArgs ?? {});
      }
    }
    const text = message.role === "user" ? contentText(message.content) : "";
    if (isSubagentReports(text)) {
      splitSubagentReports(text).map(parseSubagentResult).forEach(hasReport);
    } else if (isSubagentsStillRunning(text)) {
      // After a compaction, the calls that started them may be gone
      listedSubagents(text).forEach(waitsFor);
    } else if (isSubagentsLost(text)) {
      listedSubagents(text).forEach(hasReport);
    }
  }
  expected.forEach(hasReport);
  return { lost: [...waitedFor.values()], lastId };
}
