import { describe, expect, it } from "vitest";

import { isValidSessionId } from "../src/index.js";

describe("isValidSessionId", () => {
  it.each(["3f2a9c1e-0b7d-4e6a-9c51-2d8f7a6b4c3e", "agent_1.v2", "review-42"])(
    "accepts %j",
    (id) => {
      expect(isValidSessionId(id)).toBe(true);
    },
  );

  it.each([
    "../x",
    "..\\x",
    "/tmp/x",
    "C:\\x",
    "a/b",
    ".x",
    "..",
    "",
    "x y",
    "x\n",
  ])("refuses %j", (id) => {
    expect(isValidSessionId(id)).toBe(false);
  });
});
