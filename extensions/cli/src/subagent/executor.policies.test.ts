import type { SubagentDefinition } from "@nextcli/subagent";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  getAutoModePolicies,
  getDefaultToolPolicies,
} from "../permissions/defaultPolicies.js";
import {
  checkToolPermission,
  isToolOffered,
} from "../permissions/permissionChecker.js";
import type {
  ToolPermissions,
  ToolPermissionsSource,
} from "../permissions/types.js";
import type { ChildRun } from "../stream/runHistory.js";

import { executeSubAgent } from "./executor.js";
import { noSubagentUsage } from "./usage.js";

const { containerSet } = vi.hoisted(() => ({ containerSet: vi.fn() }));
let childPermissions: ToolPermissions | undefined;

// The parent: a headless run with the closed defaults
const headlessParent: ToolPermissions = {
  policies: getDefaultToolPolicies(true),
  unattended: true,
};
let parent = headlessParent;

vi.mock("../services/ServiceContainer.js", () => ({
  serviceContainer: { get: vi.fn(), set: containerSet },
}));

vi.mock("../services/index.js", () => ({ services: {} }));

vi.mock("../stream/streamChatResponse.helpers.js", () => ({
  readSessionPermissions: async () => parent,
}));

vi.mock("../stream/streamChatResponse.js", () => ({
  // The child runs with the permissions passed to its stream
  streamChatResponse: vi.fn(async (...args: unknown[]): Promise<string> => {
    const { getPermissions, child } = args[5] as {
      getPermissions?: ToolPermissionsSource;
      child: ChildRun;
    };
    childPermissions = await getPermissions?.();
    child.answer = "Looked around";
    return "Looked around";
  }),
}));

// A definition that leaves the session's tools as they are
const childDefinition = (
  narrowed: Partial<SubagentDefinition> = {},
): SubagentDefinition => ({
  name: "child",
  description: "Looks around",
  prompt: "",
  readonly: false,
  disallowedTools: [],
  source: "test",
  ...narrowed,
});

describe("executeSubAgent permissions", () => {
  beforeEach(() => {
    containerSet.mockClear();
    childPermissions = undefined;
    parent = headlessParent;
  });

  it("runs the child under the parent's permissions, without another subagent", async () => {
    const result = await executeSubAgent({
      definition: childDefinition(),
      agent: { model: { name: "child" }, llmApi: {} } as any,
      prompt: "look around",
      parentSessionId: "parent",
      usage: noSubagentUsage(),
      abortController: new AbortController(),
    });

    expect(result.success).toBe(true);
    const check = (name: string, args: Record<string, unknown> = {}) =>
      checkToolPermission({ name, arguments: args }, childPermissions!)
        .permission;
    expect(check("Read")).toBe("allow");
    expect(check("Bash", { command: "ls" })).toBe("allow");
    expect(check("Bash", { command: "curl https://x" })).toBe("ask");
    expect(check("Fetch")).toBe("exclude");
    expect(check("github_create_issue")).toBe("exclude");
    expect(check("Subagent")).toBe("exclude");
    expect(childPermissions!.unattended).toBe(true);
    // A mode switch in the main session during the child's run is not undone
    expect(containerSet).not.toHaveBeenCalled();
  });

  it("keeps a subagent from asking the user, even when the main session may", async () => {
    // The terminal UI: the main session may ask
    parent = { policies: getDefaultToolPolicies(false) };
    expect(
      checkToolPermission({ name: "AskQuestion", arguments: {} }, parent)
        .permission,
    ).toBe("allow");

    await executeSubAgent({
      definition: childDefinition(),
      agent: { model: { name: "child" }, llmApi: {} } as any,
      prompt: "look around",
      parentSessionId: "parent",
      usage: noSubagentUsage(),
      abortController: new AbortController(),
    });

    const check = (name: string) =>
      checkToolPermission({ name, arguments: {} }, childPermissions!)
        .permission;
    expect(check("AskQuestion")).toBe("exclude");
    expect(check("Read")).toBe("allow");
  });

  it.each([
    ["the terminal UI", getDefaultToolPolicies(false)],
    // Allows every tool, the recall tools included
    ["auto mode", getAutoModePolicies(false)],
  ])(
    "keeps a subagent from recalling the main session, under %s",
    async (_, policies) => {
      parent = { policies };
      expect(
        checkToolPermission(
          { name: "SearchHistory", arguments: { query: "x" } },
          parent,
        ).permission,
      ).toBe("allow");

      await executeSubAgent({
        definition: childDefinition(),
        agent: { model: { name: "child" }, llmApi: {} } as any,
        prompt: "look around",
        parentSessionId: "parent",
        usage: noSubagentUsage(),
        abortController: new AbortController(),
      });

      const check = (name: string, args: Record<string, unknown>) =>
        checkToolPermission({ name, arguments: args }, childPermissions!)
          .permission;
      expect(check("SearchHistory", { query: "x" })).toBe("exclude");
      expect(check("ReadHistory", { from: 0, to: 1 })).toBe("exclude");
    },
  );

  // The terminal UI asks before Edit, Write and most Bash commands, but a
  // child's stream has no way to ask: it was told "Permission denied by user".
  // executeToolCalls.test.ts runs these permissions through the approval.
  it("runs a subagent of the terminal UI as unattended: nobody can approve its calls", async () => {
    parent = { policies: getDefaultToolPolicies(false) };
    expect(isToolOffered("Edit", parent, false)).toBe(true);

    await executeSubAgent({
      definition: childDefinition(),
      agent: { model: { name: "child" }, llmApi: {} } as any,
      prompt: "look around",
      parentSessionId: "parent",
      usage: noSubagentUsage(),
      abortController: new AbortController(),
    });

    const child = childPermissions!;
    expect(child.unattended).toBe(true);
    // A tool that would need approval isn't offered
    expect(isToolOffered("Edit", child, false)).toBe(false);
    expect(isToolOffered("Write", child, false)).toBe(false);
    expect(isToolOffered("Read", child, false)).toBe(true);
    // Bash still runs the commands that only read
    expect(isToolOffered("Bash", child, false)).toBe(true);
    const check = (name: string, args: Record<string, unknown>) =>
      checkToolPermission({ name, arguments: args }, child).permission;
    expect(check("Bash", { command: "git status" })).toBe("allow");
    expect(check("Bash", { command: "rm -rf build" })).toBe("ask");
  });

  // Exit ends the whole process; the other two act for the main session's agent
  it.each([
    ["headless defaults", getDefaultToolPolicies(true)],
    ["headless auto mode", getAutoModePolicies(true)],
    [
      "an explicit --allow",
      [
        { tool: "Exit", permission: "allow" as const },
        { tool: "ReportFailure", permission: "allow" as const },
        { tool: "UploadArtifact", permission: "allow" as const },
        ...getDefaultToolPolicies(true),
      ],
    ],
  ])(
    "keeps a subagent from ending or reporting on the run, under %s",
    async (_, policies) => {
      parent = { policies, unattended: true };
      expect(isToolOffered("Exit", parent, true)).toBe(true);
      expect(
        checkToolPermission({ name: "Exit", arguments: {} }, parent).permission,
      ).toBe("allow");

      await executeSubAgent({
        definition: childDefinition(),
        agent: { model: { name: "child" }, llmApi: {} } as any,
        prompt: "look around",
        parentSessionId: "parent",
        usage: noSubagentUsage(),
        abortController: new AbortController(),
      });

      for (const name of ["Exit", "ReportFailure", "UploadArtifact"]) {
        expect(isToolOffered(name, childPermissions!, true)).toBe(false);
        expect(
          checkToolPermission({ name, arguments: {} }, childPermissions!)
            .permission,
        ).toBe("exclude");
      }
      expect(
        checkToolPermission(
          { name: "Read", arguments: { filepath: "a.ts" } },
          childPermissions!,
        ).permission,
      ).toBe("allow");
    },
  );

  describe("narrowed by its definition", () => {
    const runChild = async (narrowed: Partial<SubagentDefinition>) => {
      await executeSubAgent({
        definition: childDefinition(narrowed),
        agent: { model: { name: "child" }, llmApi: {} } as any,
        prompt: "look around",
        parentSessionId: "parent",
        usage: noSubagentUsage(),
        abortController: new AbortController(),
      });
      return childPermissions!;
    };
    const check = (
      permissions: ToolPermissions,
      name: string,
      args: Record<string, unknown> = {},
    ) => checkToolPermission({ name, arguments: args }, permissions).permission;

    // Auto mode allows every tool; the definition lists only Read
    it("gives a child only the tools it lists, even under auto mode", async () => {
      parent = { policies: getAutoModePolicies(true), unattended: true };
      expect(check(parent, "Bash", { command: "ls" })).toBe("allow");

      const child = await runChild({ tools: ["Read"] });

      expect(check(child, "Read", { filepath: "a.ts" })).toBe("allow");
      expect(isToolOffered("Read", child, true)).toBe(true);
      for (const name of ["Bash", "Write", "Fetch", "github_create_issue"]) {
        expect(check(child, name, { command: "ls" })).toBe("exclude");
        expect(isToolOffered(name, child, true)).toBe(false);
      }
    });

    it("keeps a read-only child from writing, while the session may", async () => {
      parent = { policies: getAutoModePolicies(true), unattended: true };

      const child = await runChild({ readonly: true });

      expect(child.readonly).toBe(true);
      expect(check(child, "Write", { filepath: "a.ts" })).toBe("exclude");
      expect(check(child, "Bash", { command: "git status" })).toBe("allow");
      expect(check(child, "Bash", { command: "npm test" })).toBe("ask");
    });

    it("never gives a child the tools it denies", async () => {
      parent = { policies: getAutoModePolicies(true), unattended: true };

      const child = await runChild({ disallowedTools: ["Bash"] });

      expect(check(child, "Bash", { command: "ls" })).toBe("exclude");
      expect(check(child, "Subagent")).toBe("exclude");
      expect(check(child, "Read", { filepath: "a.ts" })).toBe("allow");
    });
  });
});
