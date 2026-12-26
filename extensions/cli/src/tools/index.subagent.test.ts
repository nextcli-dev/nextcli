import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serviceContainer } from "../services/ServiceContainer.js";
import {
  InitializeToolServiceOverrides,
  ToolPermissionService,
} from "../services/ToolPermissionService.js";
import { SERVICE_NAMES } from "../services/types.js";

import { getAllAvailableTools } from "./index.js";

/**
 * Whether the tool list a run is offered has Subagent, for each kind of run:
 * the real permission defaults, one subagent defined, and whether someone can
 * answer an AskQuestion, which differs between the TUI and cn serve.
 */

const run = vi.hoisted(() => ({
  permissions: undefined as unknown,
  canAskQuestions: false,
}));

const MODEL_STATE = {
  model: { provider: "openai", name: "gpt-4", model: "gpt-4" },
};

vi.mock("../permissions/permissionsYamlLoader.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../permissions/permissionsYamlLoader.js")
  >()),
  loadPermissionsYaml: () => null,
}));

vi.mock("../services/index.js", async () => {
  const { SERVICE_NAMES } = await import("../services/types.js");
  const { serviceContainer } = await import("../services/ServiceContainer.js");
  return {
    SERVICE_NAMES,
    serviceContainer,
    services: {
      quiz: { canAskQuestions: () => run.canAskQuestions },
      toolPermissions: { getPermissions: () => run.permissions },
    },
  };
});

vi.mock("../subagent/get-agents.js", () => ({
  listSubagents: vi.fn(() => [
    {
      definition: {
        name: "scout",
        description: "Reads one file",
        prompt: "",
        readonly: false,
        disallowedTools: [],
        source: ".claude/agents/scout.md",
      },
      agent: MODEL_STATE,
    },
  ]),
}));

vi.mock("./skills.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./skills.js")>()),
  skillsTool: async () => ({ name: "Skills" }),
}));

const { listSubagents } = await import("../subagent/get-agents.js");

describe.each<{
  name: string;
  isHeadless: boolean;
  canAskQuestions: boolean;
  init: InitializeToolServiceOverrides;
  offered: boolean;
}>([
  {
    name: "the TUI",
    isHeadless: false,
    canAskQuestions: true,
    init: {},
    offered: true,
  },
  {
    name: "cn serve",
    isHeadless: false,
    canAskQuestions: false,
    init: { isHeadless: false },
    offered: true,
  },
  {
    name: "cn -p",
    isHeadless: true,
    canAskQuestions: false,
    init: { isHeadless: true },
    offered: false,
  },
  {
    name: "cn -p --allow Subagent",
    isHeadless: true,
    canAskQuestions: false,
    init: { isHeadless: true, allow: ["Subagent"] },
    offered: true,
  },
])("the tools of $name", ({ isHeadless, canAskQuestions, init, offered }) => {
  beforeEach(() => {
    vi.spyOn(serviceContainer, "get").mockImplementation(async (name) =>
      name === SERVICE_NAMES.MODEL ? MODEL_STATE : { tools: [] },
    );
    vi.mocked(listSubagents).mockClear();
    const service = new ToolPermissionService();
    service.initializeSync(init);
    run.permissions = service.getPermissions();
    run.canAskQuestions = canAskQuestions;
  });

  afterEach(() => {
    vi.mocked(serviceContainer.get).mockRestore();
  });

  it(`${offered ? "include" : "leave out"} Subagent`, async () => {
    const names = (await getAllAvailableTools(isHeadless)).map((t) => t.name);

    expect(names.includes("Subagent")).toBe(offered);
    // Left out, the subagents aren't even listed: no agent file is read
    expect(vi.mocked(listSubagents).mock.calls.length > 0).toBe(offered);
  });
});
