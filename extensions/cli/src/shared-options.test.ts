import { Command, InvalidArgumentError } from "commander";
import { describe, expect, it } from "vitest";

import {
  addCommonOptions,
  mergeParentOptions,
  parseEffortOption,
} from "./shared-options.js";

describe("--max-subagents", () => {
  it("reaches a subcommand such as cn serve", () => {
    const program = addCommonOptions(new Command());
    let options: unknown;
    program.command("serve").action((own) => {
      options = mergeParentOptions(program, own);
    });
    program.parse(["serve", "--max-subagents", "2"], { from: "user" });

    expect(options).toMatchObject({ maxSubagents: "2" });
  });
});

describe("--no-snapshots", () => {
  it.each([
    [["serve", "--no-snapshots"], false],
    [["--no-snapshots", "serve"], false],
    [["serve"], true],
  ])("reaches a subcommand: %j", (args, snapshots) => {
    const program = addCommonOptions(new Command());
    let options: unknown;
    program.command("serve").action((own) => {
      options = mergeParentOptions(program, own);
    });
    program.parse(args, { from: "user" });

    expect(options).toMatchObject({ snapshots });
  });
});

describe("--effort", () => {
  it("accepts known levels in any case", () => {
    expect(parseEffortOption("High")).toBe("high");
    expect(parseEffortOption(" xhigh ")).toBe("xhigh");
  });

  it("rejects unknown levels", () => {
    expect(() => parseEffortOption("bogus")).toThrow(InvalidArgumentError);
    expect(() => parseEffortOption("bogus")).toThrow(/Unknown effort "bogus"/);
  });
});
