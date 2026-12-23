import { describe, expect, it } from "vitest";

import { ContinueError } from "./errors.js";
import {
  isSecurityConcern,
  isSecurityConcernArgument,
  throwIfFileIsSecurityConcern,
} from "./protectedPaths.js";

describe("protected paths", () => {
  it("refuses secret files and allows ordinary source files", () => {
    expect(isSecurityConcern(".env")).toBe(true);
    expect(isSecurityConcern("file:///home/user/.env")).toBe(true);
    expect(isSecurityConcern("/etc/ssl/private.key")).toBe(true);
    expect(isSecurityConcern("src/main.ts")).toBe(false);
    expect(isSecurityConcernArgument("secrets")).toBe(true);
    expect(isSecurityConcernArgument("src/main.ts")).toBe(false);
    expect(isSecurityConcernArgument("../outside")).toBe(false);
  });

  it("throws the shared error for a protected path", () => {
    expect(() => throwIfFileIsSecurityConcern("id_rsa")).toThrow(ContinueError);
    expect(() => throwIfFileIsSecurityConcern("src/main.ts")).not.toThrow();
  });
});
