import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SubagentProgress } from "./progress.js";

describe("SubagentProgress", () => {
  let shown: string[];
  let progress: SubagentProgress;

  beforeEach(() => {
    vi.useFakeTimers();
    shown = [];
    progress = new SubagentProgress((output) => shown.push(output));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the first change at once and the ones right after it together", () => {
    progress.text("Reading");
    progress.text(" the");
    progress.text(" files");
    expect(shown).toEqual(["Reading"]);

    vi.advanceTimersByTime(100);
    expect(shown).toEqual(["Reading", "Reading the files"]);

    // Nothing changed since
    vi.advanceTimersByTime(1000);
    expect(shown).toHaveLength(2);

    // Later changes are shown the same way
    progress.text(" again");
    progress.text(" and again");
    expect(shown.slice(2)).toEqual(["Reading the files again"]);
    vi.advanceTimersByTime(100);
    expect(shown.slice(3)).toEqual(["Reading the files again and again"]);
  });

  it("marks each call when it ends", () => {
    progress.toolStarted("call_1", "Read", { filepath: "a.ts" });
    progress.toolStarted("call_2", "Bash", { command: "npm test" });
    progress.toolEnded("call_2", "errored");
    vi.advanceTimersByTime(100);

    expect(shown.at(-1)).toBe("● Read(a.ts)\n● Bash(npm test) ✗ failed");
  });

  // A late update would put the progress back over the call's result
  it("shows the last change when it ends, and nothing after", () => {
    progress.text("Reading");
    progress.text(" the files");
    progress.end();
    expect(shown).toEqual(["Reading", "Reading the files"]);

    progress.text(" late");
    vi.advanceTimersByTime(1000);
    expect(shown).toHaveLength(2);
  });

  it("shows nothing after it ended with every change shown", () => {
    progress.text("Reading");
    vi.advanceTimersByTime(1000);
    progress.end();

    progress.text(" late");
    vi.advanceTimersByTime(1000);
    expect(shown).toEqual(["Reading"]);
  });
});
