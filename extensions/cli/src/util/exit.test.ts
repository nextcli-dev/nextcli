import { afterEach, describe, expect, it, vi } from "vitest";

import { stopPreparations } from "../checkpoint/state.js";

import { exitOnInterrupt } from "./exit.js";

// cn's exit waits for the summary calls it stops
vi.mock("../checkpoint/state.js", () => ({ stopPreparations: vi.fn() }));

describe("Ctrl-C while cn exits", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exits at once on a second Ctrl-C while the first one's exit still waits", async () => {
    let release = () => {};
    vi.mocked(stopPreparations).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => {}) as never);

    const first = exitOnInterrupt(130);
    // The first Ctrl-C exits gracefully: it waits
    expect(exit).not.toHaveBeenCalled();

    await exitOnInterrupt(130);

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(130);
    release();
    await first;
    expect(exit).toHaveBeenCalledTimes(2);
  });
});
