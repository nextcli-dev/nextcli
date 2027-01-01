import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";

import { trackSubagentRun } from "../subagent/unsaved.js";

import { gracefulExit } from "./exit.js";

describe("cn's exit while subagents run", () => {
  let exit: MockInstance<typeof process.exit>;

  beforeEach(() => {
    vi.useFakeTimers();
    exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("waits until their transcripts are saved", async () => {
    const saved = Promise.withResolvers<void>();
    void trackSubagentRun(saved.promise);

    const exiting = gracefulExit(130);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(exit).not.toHaveBeenCalled();

    saved.resolve();
    await exiting;
    expect(exit).toHaveBeenCalledWith(130);
  });

  it("doesn't wait longer for one that doesn't stop", async () => {
    void trackSubagentRun(new Promise(() => {}));

    const exiting = gracefulExit(130);
    await vi.advanceTimersByTimeAsync(2_000);
    await exiting;
    expect(exit).toHaveBeenCalledWith(130);
  });
});
