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
    const getPermissions = args[6] as ToolPermissionsSource | undefined;
    childPermissions = await getPermissions?.();
    (args[8] as ChildRun).answer = "Looked around";
    return "Looked around";
  }),
}));

describe("executeSubAgent permissions", () => {
  beforeEach(() => {
    containerSet.mockClear();
    childPermissions = undefined;
    parent = headlessParent;
  });

  it("runs the child under the parent's permissions, without another subagent", async () => {
    const result = await executeSubAgent({
      agent: { model: { name: "child" }, llmApi: {} } as any,
      prompt: "look around",
      parentSessionId: "parent",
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
      agent: { model: { name: "child" }, llmApi: {} } as any,
      prompt: "look around",
      parentSessionId: "parent",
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
        agent: { model: { name: "child" }, llmApi: {} } as any,
        prompt: "look around",
        parentSessionId: "parent",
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
      agent: { model: { name: "child" }, llmApi: {} } as any,
      prompt: "look around",
      parentSessionId: "parent",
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
        agent: { model: { name: "child" }, llmApi: {} } as any,
        prompt: "look around",
        parentSessionId: "parent",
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
});
