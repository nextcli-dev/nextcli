import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";

import { env } from "../env.js";
import {
  SERVICE_NAMES,
  serviceContainer,
  services,
} from "../services/index.js";
import type {
  MCPConnectionInfo,
  ModelServiceState,
} from "../services/types.js";
import { loadMarkdownRulesWithMetadata } from "../systemMessage.js";

import { configureServeSettings, runSetting } from "./serve.settings.js";

async function choices(command: string) {
  const result = await runSetting(command, "");
  if ("message" in result) throw new Error(result.message);
  return result.choices;
}

const model = (name: string) => ({
  name,
  model: "gpt-4",
  provider: "openai",
  apiKey: "private-key",
});
const initial = {
  name: "Test",
  version: "1.0.0",
  schema: "v1",
  models: [
    model("One"),
    { ...model("Hidden"), roles: ["embed" as const] },
    model("Two"),
  ],
};

describe("serve settings", () => {
  beforeEach(() => {
    vi.mocked(loadMarkdownRulesWithMetadata).mockReturnValue([]);
    configureServeSettings({});
    services.toolPermissions.initializeSync({ mode: "normal" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("offers only chat models and switches the client and shared state together", async () => {
    const first = await services.model.initialize(initial, null);
    const options = await choices("model");
    expect(options).toEqual([
      { label: "One", description: "openai", value: "0", selected: true },
      { label: "Two", description: "openai", value: "1", selected: false },
    ]);
    for (const input of ["1x", "-1", "2", "Hidden"]) {
      await runSetting("model", input);
      expect(services.model.getState().model).toBe(first.model);
    }
    await runSetting("model", options[1].value);
    const state = await serviceContainer.get<ModelServiceState>(
      SERVICE_NAMES.MODEL,
    );
    expect(state.model?.name).toBe("Two");
    expect(state.llmApi).not.toBe(first.llmApi);
    expect(services.model.getState().llmApi).toBe(state.llmApi);
    expect((await choices("model"))[1].selected).toBe(true);
  });

  it("accepts only startup and local config IDs and preserves the current mode and flags", async () => {
    // Vitest gives each worker a private continueHome.
    const path = join(env.continueHome, "private-startup.yaml");
    const local = join(env.continueHome, "config.yaml");
    writeFileSync(path, stringify(initial));
    writeFileSync(local, stringify({ ...initial, models: [model("Local")] }));
    configureServeSettings({
      config: path,
      confineReads: true,
      exclude: ["Write"],
    });
    await services.apiClient.initialize(null);
    services.config.setState({ config: initial, configPath: path });
    const options = await choices("config");
    expect(options.map((option) => option.value)).toEqual(["startup", "local"]);
    expect(JSON.stringify(options)).not.toContain("private");
    const load = vi.spyOn(services.config, "switchConfig");
    for (const input of [path, local, "../other.yaml", "owner/slug"]) {
      await runSetting("config", input);
    }
    expect(load).not.toHaveBeenCalled();
    await runSetting("plan", "");
    await runSetting("config", options[1].value);
    expect(services.config.getState().configPath).toBe(local);
    expect(services.model.getState().model?.name).toBe("Local");
    expect(services.toolPermissions.getPermissions()).toMatchObject({
      readonly: true,
      confineReads: true,
    });
    await runSetting("config", options[0].value);
    expect(services.model.getState().model?.name).toBe("One");
    await runSetting("normal", "");
    expect(services.toolPermissions.getPermissions().policies).toContainEqual(
      expect.objectContaining({
        tool: "Write",
        permission: "exclude",
        origin: "flag",
      }),
    );
  });

  it("restores the previous configuration when connections fail and keeps errors private", async () => {
    const previous = { config: initial, configPath: "private-startup.yaml" };
    services.config.setState(previous);
    await services.apiClient.initialize(null);
    writeFileSync(join(env.continueHome, "config.yaml"), stringify(initial));
    const initialize = vi
      .spyOn(services.mcp, "initialize")
      .mockRejectedValueOnce(new Error("private-key"));
    const result = await runSetting("config", "local");
    expect(initialize).toHaveBeenLastCalledWith(initial, false, true);
    expect(services.config.getState()).toEqual(previous);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("stops and restarts only listed servers without exposing their config or errors", async () => {
    const server: MCPConnectionInfo = {
      config: { name: "Docs", url: "https://private-host.invalid" },
      status: "connected",
      warnings: ["private-warning"],
      error: "private-error",
      tools: [],
      prompts: [],
    };
    vi.spyOn(services.mcp, "getState").mockReturnValue({
      connections: [server],
      tools: [],
      prompts: [],
      mcpService: services.mcp,
    });
    const stop = vi
      .spyOn(services.mcp, "stopServer")
      .mockImplementation(async () => {
        server.status = "idle";
      });
    const restart = vi
      .spyOn(services.mcp, "restartServer")
      .mockImplementation(async () => {
        server.status = "connected";
      });
    const options = await choices("mcp");
    expect(JSON.stringify(options)).not.toContain("private");
    await runSetting("mcp", "stop:Other");
    await runSetting("mcp", "restart:https://private-host.invalid");
    expect(stop).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    const stopValue = options.find(
      (option) => option.label === "Stop Docs",
    )!.value;
    stop.mockResolvedValueOnce(undefined);
    expect(await runSetting("mcp", stopValue)).toEqual({
      message: "Could not stop Docs",
    });
    await runSetting("mcp", stopValue);
    expect(stop).toHaveBeenCalledWith("Docs");
    const remaining = await choices("mcp");
    expect(remaining).toHaveLength(1);
    await runSetting("mcp", remaining[0].value);
    expect(restart).toHaveBeenCalledWith("Docs");
  });

  it("cycles in TUI order and also accepts direct mode switches", async () => {
    for (const expected of ["plan", "auto", "normal"]) {
      await runSetting("mode", "cycle");
      expect(services.toolPermissions.getCurrentMode()).toBe(expected);
    }
    for (const command of ["auto", "plan", "normal"]) {
      await runSetting(command, "");
      expect(services.toolPermissions.getCurrentMode()).toBe(command);
      expect(services.toolPermissions.getPermissions().readonly).toBe(
        command === "plan",
      );
    }
    await runSetting("mode", "unknown");
    await runSetting("auto", "unexpected");
    expect(services.toolPermissions.getCurrentMode()).toBe("normal");
  });

  it("never cycles or switches out of --readonly", async () => {
    configureServeSettings({ readonly: true });
    services.toolPermissions.initializeSync({ mode: "plan" });
    for (const [command, arg] of [
      ["normal", ""],
      ["auto", ""],
      ["mode", "cycle"],
      ["mode", "auto"],
    ]) {
      await runSetting(command, arg);
      expect(services.toolPermissions.getPermissions().readonly).toBe(true);
    }
  });

  it("keeps explicit tool restrictions in force when cycling or choosing auto", async () => {
    configureServeSettings({ ask: ["Bash"] });
    await runSetting("auto", "");
    expect(services.toolPermissions.getCurrentMode()).toBe("normal");
    await runSetting("plan", "");
    await runSetting("mode", "cycle");
    expect(services.toolPermissions.getCurrentMode()).toBe("normal");
  });
});
