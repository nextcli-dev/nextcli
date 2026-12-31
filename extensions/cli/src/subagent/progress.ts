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

/** Each update redraws the terminal, and several subagents stream at once */
const SHOW_EVERY_MS = 100;

/**
 * What a running subagent shows under its Subagent call: the text it writes
 * and one line per tool call, marked when the call ends. Tool output stays
 * out: the subagent reads it, and its report says what it found.
 */
export class SubagentProgress {
  private readonly entries: Entry[] = [];
  private timer: NodeJS.Timeout | undefined;
  private changed = false;
  private ended = false;

  constructor(private readonly show: (output: string) => void = () => {}) {}

  /** Shows a change at once, or with the others made within SHOW_EVERY_MS */
  private update(): void {
    if (this.ended) return;
    this.changed = true;
    if (!this.timer) {
      this.showChanges();
      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (this.changed) {
          this.update();
        }
      }, SHOW_EVERY_MS);
    }
  }

  private showChanges(): void {
    if (this.changed) {
      this.changed = false;
      this.show(this.render());
    }
  }

  /**
   * Shows what is still to be shown. Nothing may come later: the call's
   * result takes the place of its progress.
   */
  end(): void {
    this.ended = true;
    clearTimeout(this.timer);
    this.showChanges();
  }

  text(chunk: string): void {
    const last = this.entries.at(-1);
    if (last?.kind === "text") {
      last.text += chunk;
    } else {
      this.entries.push({ kind: "text", text: chunk });
    }
    this.update();
  }

  toolStarted(id: string | undefined, name: string, args: unknown): void {
    const argument = formatFirstToolArgument(args);
    this.entries.push({
      kind: "tool",
      id,
      title: argument ? `${name}(${argument})` : name,
    });
    this.update();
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
      this.update();
    }
  }

  private render(): string {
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
