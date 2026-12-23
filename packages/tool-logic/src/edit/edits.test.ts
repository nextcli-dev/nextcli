import { describe, expect, it } from "vitest";

import { ContinueError, ContinueErrorReason } from "../errors.js";
import { validateSingleEdit } from "./findAndReplaceUtils.js";
import {
  executeFindAndReplace,
  executeMultiFindAndReplace,
} from "./performReplace.js";

describe("shared edits", () => {
  it("applies edits in order", () => {
    const result = executeMultiFindAndReplace("alpha beta", [
      { old_string: "alpha", new_string: "one" },
      { old_string: "one beta", new_string: "done" },
    ]);
    expect(result).toBe("done");
  });

  it("matches LF search text in a CRLF file and writes CRLF back", () => {
    const result = executeFindAndReplace(
      "keep\r\nold line\r\n",
      "old line",
      "new line",
      false,
    );
    expect(result).toBe("keep\r\nnew line\r\n");
  });

  it("refuses an edit whose old and new text are the same", () => {
    expect(() => validateSingleEdit("same", "same", false)).toThrow(
      ContinueError,
    );
    try {
      validateSingleEdit("same", "same", false);
    } catch (error) {
      expect(error).toBeInstanceOf(ContinueError);
      expect((error as ContinueError).reason).toBe(
        ContinueErrorReason.FindAndReplaceIdenticalOldAndNewStrings,
      );
    }
  });

  it("refuses a search string that is not in the file", () => {
    expect(() =>
      executeFindAndReplace("alpha", "missing", "beta", false),
    ).toThrow(ContinueError);
  });
});
