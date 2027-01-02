import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { env } from "../env.js";
import type { PermissionMode } from "../permissions/types.js";
import {
  SERVICE_NAMES,
  serviceContainer,
  services,
} from "../services/index.js";

import type { ExtendedCommandOptions } from "./BaseCommandOptions.js";

interface Choice {
  label: string;
  value: string;
  description?: string;
  selected?: boolean;
}

type Result = { message: string } | { title: string; choices: Choice[] };

// The permission service cannot distinguish --readonly from a temporary /plan.
// Keep the startup options, never command arguments, for config reloads too.
let startup: ExtendedCommandOptions = {};

export function configureServeSettings(options: ExtendedCommandOptions) {
  startup = options;
}

const modes: PermissionMode[] = ["normal", "plan", "auto"];

function mode(arg: string): Result {
  const current = services.toolPermissions.getCurrentMode();
  if (startup.readonly) {
    return { message: "Plan mode is locked by --readonly." };
  }
  // Without an agent file, auto policies replace even explicit ask/exclude rules.
  const allowed =
    startup.ask?.length || startup.exclude?.length
      ? modes.filter((name) => name !== "auto")
      : modes;
  if (!arg) {
    return {
      title: "Permission mode",
      choices: allowed.map((name) => ({
        label: name,
        value: name,
        selected: name === current,
      })),
    };
  }
  const next =
    arg === "cycle"
      ? allowed[(allowed.indexOf(current) + 1) % allowed.length]
      : allowed.find((name) => name === arg);
  if (!next) return { message: "Permission mode not available." };
  services.toolPermissions.switchMode(next);
  return { message: `Permission mode: ${next}` };
}

async function model(arg: string): Promise<Result> {
  const models = services.model.getAvailableChatModels();
  if (!arg) {
    const current = services.model.getCurrentModelIndex();
    return {
      title: "Select model",
      choices: models.map(({ name, index, provider }) => ({
        label: name,
        value: String(index),
        description: provider,
        selected: index === current,
      })),
    };
  }
  const choice = models.find(({ index }) => String(index) === arg);
  if (!choice) return { message: "Model not available." };
  const state = await services.model.switchModel(choice.index);
  serviceContainer.set(SERVICE_NAMES.MODEL, state);
  return { message: `Switched to model: ${choice.name}` };
}

// A container reload would reapply --config and the original mode. Rebuild
// the dependents with the chosen config and the session's current mode.
async function loadConfig(configPath: string) {
  const previous = services.config.getState();
  const { apiClient } = services.apiClient.getState();
  const { authConfig } = services.auth.getState();
  const agentFileState = services.agentFile.getState();
  if (!apiClient || !previous.config) throw new Error("Config unavailable");
  const { config } = await services.config.switchConfig({
    configPath,
    apiClient,
    authConfig,
    agentFileState,
    injectedConfigOptions: startup,
    isHeadless: true,
  });
  try {
    if (!config) throw new Error("Config unavailable");
    const mcp = await services.mcp.initialize(config, !!startup.agent, true);
    const state = await services.model.initialize(
      config,
      authConfig,
      agentFileState,
    );
    serviceContainer.set(SERVICE_NAMES.MODEL, state);
    services.toolPermissions.initializeSync(
      {
        allow: startup.allow,
        ask: startup.ask,
        exclude: startup.exclude,
        confineReads: startup.confineReads,
        mode: services.toolPermissions.getCurrentMode(),
      },
      agentFileState,
      mcp,
    );
  } catch (error) {
    services.config.setState(previous);
    await services.mcp.initialize(previous.config, !!startup.agent, true);
    throw error;
  }
}

async function config(arg: string): Promise<Result> {
  const local = join(env.continueHome, "config.yaml");
  const current = services.config.getState().configPath;
  const choices: Choice[] = [];
  if (startup.config && resolve(startup.config) !== resolve(local)) {
    choices.push({
      label: "Startup configuration",
      value: "startup",
      selected: current === startup.config,
    });
  }
  if (existsSync(local)) {
    choices.push({
      label: "Local config.yaml",
      value: "local",
      selected: !current || resolve(current) === resolve(local),
    });
  }
  if (!arg) return { title: "Select configuration", choices };
  const choice = choices.find(({ value }) => value === arg);
  if (!choice) return { message: "Configuration not available." };
  await loadConfig(choice.value === "local" ? local : startup.config!);
  return { message: `Loaded ${choice.label}` };
}

async function mcp(arg: string): Promise<Result> {
  const choices: Choice[] = [];
  for (const { config, status, tools } of services.mcp.getState().connections) {
    if (status === "connecting") continue;
    const { name } = config;
    const actions = status === "connected" ? ["Stop", "Restart"] : ["Restart"];
    for (const action of actions) {
      const value = `${action.toLowerCase()}:${name}`;
      choices.push({
        label: `${action} ${name}`,
        value,
        description: `${status} · ${tools.length} tools`,
      });
      if (arg !== value) continue;
      const stop = action === "Stop";
      if (stop) await services.mcp.stopServer(name);
      else await services.mcp.restartServer(name);
      // Both operations can resolve even on a transport failure.
      const updated = services.mcp
        .getState()
        .connections.find((server) => server.config.name === name);
      if (updated?.status !== (stop ? "idle" : "connected")) {
        return { message: `Could not ${action.toLowerCase()} ${name}` };
      }
      return { message: `${stop ? "Stopped" : "Restarted"} ${name}` };
    }
  }
  if (arg) return { message: "MCP action not available." };
  return { title: "MCP servers", choices };
}

export async function runSetting(
  command: string,
  arg: string,
): Promise<Result> {
  try {
    switch (command) {
      case "model":
        return await model(arg);
      case "config":
        return await config(arg);
      case "mcp":
        return await mcp(arg);
      case "mode":
        return mode(arg);
      case "plan":
      case "auto":
      case "normal":
        if (!arg) return mode(command);
    }
    return { message: "Unknown setting." };
  } catch {
    // Loader and transport errors can include keys, command lines and URLs.
    return { message: "Could not apply setting. Check the server logs." };
  }
}
