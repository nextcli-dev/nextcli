import fs from "node:fs";

import { getGlobalContextFilePath } from "@nextcli/local-state";
import { afterEach, describe, expect, it, vi } from "vitest";

import { globalContext } from "./globalContext.js";

describe("globalContext", () => {
  afterEach(() => {
    fs.rmSync(getGlobalContextFilePath(), { force: true });
    vi.restoreAllMocks();
  });

  it("keeps the IDE's privacy settings when it rewrites a damaged file", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = getGlobalContextFilePath();
    fs.writeFileSync(
      file,
      '{"sharedConfig": {"allowAnonymousTelemetry": false}, "cliSelectedModel": ',
    );

    globalContext.update("cliSelectedModel", "gpt");

    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      sharedConfig: { allowAnonymousTelemetry: false },
      cliSelectedModel: "gpt",
    });
  });
});
