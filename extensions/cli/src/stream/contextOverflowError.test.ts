import { describe, expect, it, vi } from "vitest";

import {
  ContextOverflowError,
  retryAfterOverflow,
} from "./contextOverflowError.js";

const overflow = () =>
  new ContextOverflowError("maximum context length is 8000 tokens");

/** A call whose first send fails with `first`, and the parts it calls */
function call(
  first: Error | undefined,
  options: {
    retryable?: boolean;
    compacted?: boolean;
    second?: Error;
    escape?: boolean;
  } = {},
) {
  const controller = new AbortController();
  const parts = {
    send: vi.fn(async () => {
      if (first) {
        throw first;
      }
      return "first answer";
    }),
    compact: vi.fn(async () => {
      if (options.escape) {
        controller.abort();
      }
      return options.compacted ?? true;
    }),
    sendAgain: vi.fn(async () => {
      if (options.second) {
        throw options.second;
      }
      return "answer after compacting";
    }),
  };
  return {
    parts,
    result: retryAfterOverflow({
      ...parts,
      retryable: options.retryable ?? true,
      signal: controller.signal,
      cancelled: "cancelled",
    }),
  };
}

describe("retryAfterOverflow", () => {
  it("returns the answer when the request fits", async () => {
    const { parts, result } = call(undefined);
    await expect(result).resolves.toBe("first answer");
    expect(parts.compact).not.toHaveBeenCalled();
  });

  it("compacts once and sends again when the provider finds the request too long", async () => {
    const { parts, result } = call(overflow());
    await expect(result).resolves.toBe("answer after compacting");
    expect(parts.compact).toHaveBeenCalledTimes(1);
    expect(parts.sendAgain).toHaveBeenCalledTimes(1);
  });

  it("ends the run on a second overflow, without compacting again", async () => {
    const second = overflow();
    const { parts, result } = call(overflow(), { second });
    await expect(result).rejects.toBe(second);
    expect(parts.compact).toHaveBeenCalledTimes(1);
  });

  it("ends the run with the provider's error when nothing was compacted", async () => {
    const first = overflow();
    const { parts, result } = call(first, { compacted: false });
    await expect(result).rejects.toBe(first);
    expect(parts.sendAgain).not.toHaveBeenCalled();
  });

  it("never retries another error", async () => {
    const first = new Error("503 Service Unavailable");
    const { parts, result } = call(first);
    await expect(result).rejects.toBe(first);
    expect(parts.compact).not.toHaveBeenCalled();
  });

  it("never compacts when the call may not be retried (legacy mode, a run's last call)", async () => {
    const first = overflow();
    const { parts, result } = call(first, { retryable: false });
    await expect(result).rejects.toBe(first);
    expect(parts.compact).not.toHaveBeenCalled();
  });

  it("gives the cancelled answer when Escape stopped the compaction, and sends nothing again", async () => {
    const { parts, result } = call(overflow(), {
      compacted: false,
      escape: true,
    });
    await expect(result).resolves.toBe("cancelled");
    expect(parts.sendAgain).not.toHaveBeenCalled();
  });
});
