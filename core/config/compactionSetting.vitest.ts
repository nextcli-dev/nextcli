import { afterEach, describe, expect, it } from "vitest";

import { ContinueConfig } from "..";

import { withCompaction } from "./load";
import { modifyAnyConfigWithSharedConfig } from "./sharedConfig";

describe("the compaction setting", () => {
  afterEach(() => {
    delete process.env.NEXTCLI_COMPACTION;
  });

  it("reaches the config's experimental options", () => {
    const config = modifyAnyConfigWithSharedConfig(
      { experimental: {} } as ContinueConfig,
      { compaction: "checkpoint" },
    );
    expect(config.experimental?.compaction).toBe("checkpoint");
  });

  it("is checkpoint for the chat unless the setting was turned off", () => {
    expect(withCompaction(undefined)).toEqual({ compaction: "checkpoint" });
    expect(withCompaction({ enableExperimentalTools: true })).toEqual({
      enableExperimentalTools: true,
      compaction: "checkpoint",
    });
    expect(withCompaction({ compaction: "legacy" })).toEqual({
      compaction: "legacy",
    });
  });

  it("gives way to NEXTCLI_COMPACTION in the environment, which ignores other values", () => {
    process.env.NEXTCLI_COMPACTION = " Checkpoint ";
    expect(withCompaction({ compaction: "legacy" })).toEqual({
      compaction: "checkpoint",
    });

    process.env.NEXTCLI_COMPACTION = "legacy";
    expect(withCompaction(undefined)).toEqual({ compaction: "legacy" });

    process.env.NEXTCLI_COMPACTION = "on";
    expect(withCompaction({ compaction: "legacy" })).toEqual({
      compaction: "legacy",
    });
  });
});
