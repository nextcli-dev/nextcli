import { afterEach, describe, expect, it } from "vitest";

import { ContinueConfig } from "..";

import { withCompactionFromEnv } from "./load";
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

  it("gives way to NEXTCLI_COMPACTION in the environment, which ignores other values", () => {
    process.env.NEXTCLI_COMPACTION = " Checkpoint ";
    expect(withCompactionFromEnv({ compaction: "legacy" })).toEqual({
      compaction: "checkpoint",
    });

    process.env.NEXTCLI_COMPACTION = "on";
    expect(withCompactionFromEnv({ compaction: "legacy" })).toEqual({
      compaction: "legacy",
    });
  });
});
