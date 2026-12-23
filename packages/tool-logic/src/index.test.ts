import { describe, expect, it } from "vitest";

import {
  generateOpenAIToolCallId,
  getLastNPathParts,
  removeCodeBlocksAndTrim,
  removeQuotesAndEscapes,
  stripImages,
} from "./index.js";

describe("stripImages", () => {
  it("keeps a string and joins text parts", () => {
    expect(stripImages("plain")).toBe("plain");
    expect(
      stripImages([
        { type: "text", text: "one" },
        { type: "imageUrl" },
        { type: "text", text: "two" },
      ]),
    ).toBe("one\ntwo");
  });
});

describe("generateOpenAIToolCallId", () => {
  it("is call_ plus 24 letters and digits", () => {
    const id = generateOpenAIToolCallId();
    expect(id).toMatch(/^call_[A-Za-z0-9]{24}$/);
  });
});

describe("getLastNPathParts", () => {
  it("keeps the last segments and uses forward slashes", () => {
    expect(getLastNPathParts("path/to/some/file.txt", 2)).toBe("some/file.txt");
    expect(getLastNPathParts("path\\to\\some\\file.txt", 2)).toBe(
      "some/file.txt",
    );
    expect(getLastNPathParts("path/to/some/file.txt", 0)).toBe("");
  });
});

describe("title text", () => {
  it("strips quotes, code fences, and think blocks", () => {
    expect(removeQuotesAndEscapes('  "Hello"  ')).toBe("Hello");
    expect(
      removeCodeBlocksAndTrim("Title\n```ts\ncode\n```\n<think>x</think>"),
    ).toBe("Title");
  });
});
