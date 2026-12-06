import { describe, expect, it } from "vitest";

import {
  CURRENT_SESSION_LABEL,
  isCurrentSessionLabel,
  isValidSessionId,
} from "../src/index.js";

describe("isValidSessionId", () => {
  it.each([
    "3f2a9c1e-0b7d-4e6a-9c51-2d8f7a6b4c3e",
    "agent_1.v2",
    "review-42",
    // Only the whole name is the index's, and only these the devices'
    "sessions-2",
    "sessions.v2",
    "my-sessions",
    "console",
    "nullable",
    "auxiliary",
    "COM10",
    "lpt",
  ])("accepts %j", (id) => {
    expect(isValidSessionId(id)).toBe(true);
  });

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
    // sessions.json is the index, and Sessions.json is the same file on the
    // default macOS and Windows volumes
    "sessions",
    "Sessions",
    "SESSIONS",
    // Windows opens the device for NUL.json and NUL.v2.json
    "NUL",
    "nul",
    "NUL.v2",
    "con",
    "PRN",
    "Aux",
    "COM1",
    "lpt9",
  ])("refuses %j", (id) => {
    expect(isValidSessionId(id)).toBe(false);
  });
});

describe("isCurrentSessionLabel", () => {
  it.each(["", "  ", "this session", "This Session", "  this session\n"])(
    "accepts %j",
    (v) => {
      expect(isCurrentSessionLabel(v)).toBe(true);
    },
  );
  it.each([
    "3f2a9c1e-0b7d-4e6a-9c51-2d8f7a6b4c3e",
    // A session id too (cn serve --id this), so it names that session
    "this",
    " THIS ",
    "this-session",
    "thisx",
    "this session #12",
    "that",
  ])("rejects %j", (v) => {
    expect(isCurrentSessionLabel(v)).toBe(false);
  });

  it("never takes a session id for the label", () => {
    expect(isValidSessionId("this")).toBe(true);
    expect(isValidSessionId(CURRENT_SESSION_LABEL)).toBe(false);
  });
});
