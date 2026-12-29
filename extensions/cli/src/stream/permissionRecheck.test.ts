import { afterEach, describe, expect, it, vi } from "vitest";

import { toolPermissionManager } from "../permissions/permissionManager.js";
import type { ToolPermissionPolicy } from "../permissions/types.js";
import type { PreprocessedToolCall, Tool } from "../tools/types.js";

import { executeStreamedToolCalls } from "./streamChatResponse.helpers.js";

afterEach(() => {
  for (const requestId of toolPermissionManager.getPendingRequestIds()) {
    toolPermissionManager.rejectRequest(requestId);
  }
});

// Edit is prepared before it asks, and its prepared arguments name the path
// differently, so a rule for a path can't be checked against them
const edit = (
  file_path: string,
  run: () => Promise<string>,
): PreprocessedToolCall => ({
  id: file_path,
  name: "Edit",
  arguments: { file_path },
  argumentsStr: JSON.stringify({ file_path }),
  startNotified: false,
  tool: { name: "Edit", run } as unknown as Tool,
  preprocessResult: { args: { resolvedPath: file_path } },
});

describe("approveAllowed after a rule changed", () => {
  it("still asks for a path another rule asks for", async () => {
    let policies: ToolPermissionPolicy[] = [
      { tool: "Edit", permission: "ask" },
    ];
    const run = vi.fn(async () => "edited");
    const start = (file: string) =>
      executeStreamedToolCalls(
        [edit(file, run)],
        { onToolPermissionRequest: () => {} },
        false,
        undefined,
        async () => ({ policies }),
        () => {},
      );
    const covered = start("src/a.ts");
    const guarded = start("secrets/key.ts");
    await vi.waitFor(() =>
      expect(toolPermissionManager.getPendingRequestIds()).toHaveLength(2),
    );
    const [, guardedId] = toolPermissionManager.getPendingRequestIds();

    policies = [
      {
        tool: "Edit",
        permission: "ask",
        argumentMatches: { file_path: "secrets/**" },
      },
      { tool: "Edit", permission: "allow" },
    ];
    await toolPermissionManager.approveAllowed();

    expect(toolPermissionManager.getPendingRequestIds()).toEqual([guardedId]);
    await covered;
    expect(run).toHaveBeenCalledTimes(1);

    toolPermissionManager.rejectRequest(guardedId);
    await guarded;
    expect(run).toHaveBeenCalledTimes(1);
  });
});
