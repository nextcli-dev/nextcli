import type { ToolStatus } from "@nextcli/chat-contracts";

import { formatFirstToolArgument } from "../tools/formatters.js";

type Entry =
  | { kind: "text"; text: string }
  | { kind: "tool"; id?: string; title: string; status?: ToolStatus };

const STATUS_MARKS: Partial<Record<ToolStatus, string>> = {
  done: "✓",
  errored: "✗ failed",
  canceled: "✗ refused",
};

/**
 * What a running subagent shows under its Subagent call: the text it writes
 * and one line per tool call, marked when the call ends. Tool output stays
 * out: the subagent reads it, and its report says what it found.
 */
export class SubagentProgress {
  private readonly entries: Entry[] = [];

  text(chunk: string): void {
    const last = this.entries.at(-1);
    if (last?.kind === "text") {
      last.text += chunk;
    } else {
      this.entries.push({ kind: "text", text: chunk });
    }
  }

  toolStarted(id: string | undefined, name: string, args: unknown): void {
    const argument = formatFirstToolArgument(args);
    this.entries.push({
      kind: "tool",
      id,
      title: argument ? `${name}(${argument})` : name,
    });
  }

  /**
   * Marks the call that ended. Calls of one tool run in parallel and can end
   * in any order, so the call's id says which line it is.
   */
  toolEnded(id: string | undefined, status: ToolStatus): void {
    const entry = this.entries.find(
      (e) => e.kind === "tool" && e.id === id && !e.status,
    );
    if (entry?.kind === "tool") {
      entry.status = status;
    }
  }

  render(): string {
    return this.entries
      .map((entry) => {
        if (entry.kind === "text") {
          return entry.text.trim();
        }
        const mark = entry.status ? STATUS_MARKS[entry.status] : undefined;
        return `● ${entry.title}${mark ? ` ${mark}` : ""}`;
      })
      .filter(Boolean)
      .join("\n");
  }
}
