import { describe, expect, it } from "vitest";

import { ContinueError, ContinueErrorReason, getRootCause } from "./errors.js";

describe("ContinueError", () => {
  it("keeps one class identity and the reason code", () => {
    const error = new ContinueError(
      ContinueErrorReason.FileIsSecurityConcern,
      "blocked",
    );
    expect(error).toBeInstanceOf(ContinueError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ContinueError");
    expect(error.reason).toBe("file_is_security_concern");
    expect(error.message).toBe("blocked");
  });

  it("walks cause to the root", () => {
    const root = new ContinueError(ContinueErrorReason.Unknown, "root");
    const wrapped = new Error("wrap", { cause: root });
    expect(getRootCause(wrapped)).toBe(root);
  });
});
