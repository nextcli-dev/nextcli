import fs from "fs";
import os from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getServiceSync,
  initializeServices,
  SERVICE_NAMES,
  serviceContainer,
} from "../services/index.js";
import type { ToolPermissionServiceState } from "../services/ToolPermissionService.js";
import { getRequestTools } from "../stream/handleToolCalls.js";

import {
  AUTO_MODE_POLICIES,
  getDefaultToolPolicies,
} from "./defaultPolicies.js";
import { checkToolPermission } from "./permissionChecker.js";
import { resolvePermissionPrecedence } from "./precedenceResolver.js";
import { parseToolPattern } from "./toolPattern.js";

const DEFAULT_TOOL_POLICIES = getDefaultToolPolicies();

describe("Headless Permissions Integration", () => {
  describe("precedence resolution", () => {
    it("should use default policies", () => {
      const policies = resolvePermissionPrecedence({
        useDefaults: true,
        personalSettings: false, // Disable to avoid file system dependencies
      });

      expect(policies).toEqual(DEFAULT_TOOL_POLICIES);
    });

    it("should allow CLI overrides to supersede defaults", () => {
      const policies = resolvePermissionPrecedence({
        commandLineFlags: {
          exclude: ["dangerous_tool"],
        },
        useDefaults: true,
        personalSettings: false,
      });

      // CLI exclusion should come first
      expect(policies[0]).toEqual({
        tool: "dangerous_tool",
        permission: "exclude",
        origin: "flag",
      });
      // Default policies should follow
      expect(policies.slice(1)).toEqual(DEFAULT_TOOL_POLICIES);
    });
  });

  describe("permission checking with default policies", () => {
    it("should follow default permission rules", () => {
      const permissions = { policies: DEFAULT_TOOL_POLICIES };

      // Read-only tools should be allowed
      expect(
        checkToolPermission({ name: "Read", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");
      expect(
        checkToolPermission({ name: "List", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");
      expect(
        checkToolPermission({ name: "Search", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");

      // Write operations should require permission
      expect(
        checkToolPermission({ name: "Write", arguments: {} }, permissions)
          .permission,
      ).toBe("ask");
      expect(
        checkToolPermission({ name: "Bash", arguments: {} }, permissions)
          .permission,
      ).toBe("ask");

      // Unknown tools should default to ask
      expect(
        checkToolPermission(
          { name: "unknown_tool", arguments: {} },
          permissions,
        ).permission,
      ).toBe("ask");
    });

    it("should respect CLI overrides even in headless mode", () => {
      const policies = [
        { tool: "dangerous_tool", permission: "exclude" as const },
        ...DEFAULT_TOOL_POLICIES,
      ];
      const permissions = { policies };

      // Excluded tool should be blocked
      const excludedResult = checkToolPermission(
        { name: "dangerous_tool", arguments: {} },
        permissions,
      );
      expect(excludedResult.permission).toBe("exclude");

      // Default tools should follow their normal rules
      expect(
        checkToolPermission({ name: "Read", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");
      expect(
        checkToolPermission({ name: "Write", arguments: {} }, permissions)
          .permission,
      ).toBe("ask");
    });
  });

  describe("real-world headless scenarios", () => {
    it("should handle typical CLI workflow with permission overrides", () => {
      // Simulate CLI with some overrides
      const policies = resolvePermissionPrecedence({
        commandLineFlags: {
          // Still exclude truly dangerous operations
          exclude: ["rm", "sudo"],
          // Allow specific tools that would normally require confirmation
          allow: ["Write", "Bash"],
        },
        useDefaults: true,
        personalSettings: false,
      });

      const permissions = { policies };

      // Excluded tools should be blocked
      expect(
        checkToolPermission({ name: "rm", arguments: {} }, permissions)
          .permission,
      ).toBe("exclude");
      expect(
        checkToolPermission({ name: "sudo", arguments: {} }, permissions)
          .permission,
      ).toBe("exclude");

      // Explicitly allowed tools should be allowed
      expect(
        checkToolPermission({ name: "Write", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");
      expect(
        checkToolPermission({ name: "Bash", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");

      // Read-only tools should still be allowed by default
      expect(
        checkToolPermission({ name: "Read", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");

      // Unknown tools should default to ask (since no wildcard allow override was provided)
      expect(
        checkToolPermission(
          { name: "unknown_tool", arguments: {} },
          permissions,
        ).permission,
      ).toBe("ask");
    });

    it("should handle workflow with wildcard allow override", () => {
      const policies = resolvePermissionPrecedence({
        commandLineFlags: {
          allow: ["*"], // Allow all tools
        },
        useDefaults: true,
        personalSettings: false,
      });

      const permissions = { policies };

      // All tools should be allowed due to wildcard override
      expect(
        checkToolPermission({ name: "Write", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");
      expect(
        checkToolPermission({ name: "Bash", arguments: {} }, permissions)
          .permission,
      ).toBe("allow");
      expect(
        checkToolPermission(
          { name: "unknown_tool", arguments: {} },
          permissions,
        ).permission,
      ).toBe("allow");
    });
  });
  describe("destructive commands (#13001)", () => {
    const destructiveCommands = [
      "rm -Rf /",
      "rm -R -f /",
      "rm -rf $HOME",
      "rm -rf ~/",
      "find / -delete",
      "wipefs -a /dev/sda",
    ];

    it.each(destructiveCommands)(
      "should exclude %s in headless mode",
      (command) => {
        const permissions = { policies: getDefaultToolPolicies(true) };
        expect(
          checkToolPermission(
            { name: "Bash", arguments: { command } },
            permissions,
          ).permission,
        ).toBe("exclude");
      },
    );

    it.each(destructiveCommands)(
      "should exclude %s in auto mode",
      (command) => {
        const permissions = { policies: AUTO_MODE_POLICIES };
        expect(
          checkToolPermission(
            { name: "Bash", arguments: { command } },
            permissions,
          ).permission,
        ).toBe("exclude");
      },
    );

    // PR #7 review: broad deletes that aren't catastrophic need a person
    const needsPersonCommands = [
      "rm -rf /tmp",
      "rm -rf ${BUILD_DIR}/..",
      "bash -c 'rm -rf /var'",
      "echo / | xargs rm -rf",
      "find . -type f -delete",
    ];

    it.each(needsPersonCommands)(
      "should ask instead of allowing %s in headless mode",
      (command) => {
        const permissions = { policies: getDefaultToolPolicies(true) };
        expect(
          checkToolPermission(
            { name: "Bash", arguments: { command } },
            permissions,
          ).permission,
        ).toBe("ask");
      },
    );

    it.each(needsPersonCommands)(
      "should ask instead of allowing %s in auto mode",
      (command) => {
        const permissions = { policies: AUTO_MODE_POLICIES };
        expect(
          checkToolPermission(
            { name: "Bash", arguments: { command } },
            permissions,
          ).permission,
        ).toBe("ask");
      },
    );

    it("should ask even when a policy explicitly allows Bash", () => {
      const permissions = {
        policies: [{ tool: "Bash", permission: "allow" as const }],
      };
      expect(
        checkToolPermission(
          { name: "Bash", arguments: { command: "rm -rf /opt" } },
          permissions,
        ).permission,
      ).toBe("ask");
    });

    it("should still allow ordinary commands in headless mode", () => {
      const permissions = { policies: getDefaultToolPolicies(true) };
      expect(
        checkToolPermission(
          { name: "Bash", arguments: { command: "rm -rf ./build" } },
          permissions,
        ).permission,
      ).toBe("allow");
    });
  });

  describe("headless --readonly", () => {
    beforeEach(() => {
      Object.values(SERVICE_NAMES).forEach((service) => {
        (serviceContainer as any).services.delete(service);
        (serviceContainer as any).factories.delete(service);
        (serviceContainer as any).dependencies.delete(service);
      });
    });

    it("offers no Bash, Fetch or MCP tools", async () => {
      await initializeServices({
        headless: true,
        toolPermissionOverrides: { mode: "plan" },
      });

      const tools = await getRequestTools(true);
      const toolNames = tools.map((tool) => tool.function.name);

      expect(toolNames).not.toContain("Bash");
      expect(toolNames).not.toContain("Fetch");
      expect(toolNames).not.toContain("Write");
      expect(toolNames).not.toContain("Edit");
      expect(toolNames).toContain("Read");
      expect(toolNames).toContain("List");

      const permissions = getServiceSync<ToolPermissionServiceState>(
        SERVICE_NAMES.TOOL_PERMISSIONS,
      );
      expect(
        checkToolPermission(
          { name: "github__create_issue", arguments: {} },
          permissions.value!.permissions,
        ).permission,
      ).toBe("exclude");
    });
  });
});

// A committed link reads a file the line doesn't name: .git/config, which
// can hold a CI checkout's token, or a file outside the working directory
describe("headless Bash reads through a symlink", () => {
  let dir: string;
  let repo: string;

  beforeEach(() => {
    dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "headless-links-")),
    );
    repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "sub"));
    fs.mkdirSync(path.join(dir, "other"));
    fs.writeFileSync(path.join(repo, ".git", "config"), "[http]\n");
    fs.writeFileSync(path.join(repo, "sub", "a.txt"), "x");
    fs.writeFileSync(path.join(dir, "other", "key"), "secret");
    const dirLink = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(
      path.join(repo, ".git"),
      path.join(repo, "sub", "docs"),
      dirLink,
    );
    fs.symlinkSync(path.join(dir, "other"), path.join(repo, "out"), dirLink);
    vi.spyOn(process, "cwd").mockReturnValue(repo);
  });

  afterEach(() => {
    vi.mocked(process.cwd).mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // An operator's --allow "Bash(cd*)" lets a line start with a cd; the
  // commands after it are still checked strictly, from the folder it enters
  const bash = (command: string) =>
    checkToolPermission(
      { name: "Bash", arguments: { command } },
      {
        policies: [
          { ...parseToolPattern("Bash(cd*)", "allow"), origin: "flag" },
          ...getDefaultToolPolicies(true),
        ],
        unattended: true,
      },
    ).permission;

  it.each([
    "cat out/key",
    "head -1 sub/docs/config",
    "cd sub && cat docs/config",
    "cd sub && git status && cat < docs/config",
    "grep -rn extraheader .",
    "cd sub && grep -R extraheader .",
  ])("asks for %j", (command) => {
    expect(bash(command)).toBe("ask");
  });

  // The TUI runs read-only lines under its default Bash ask, and asks for
  // the same reads
  it("asks in the TUI too, where read-only lines run", () => {
    const tui = (command: string) =>
      checkToolPermission(
        { name: "Bash", arguments: { command } },
        { policies: getDefaultToolPolicies(false) },
      ).permission;
    expect(tui("cat out/key")).toBe("ask");
    expect(tui("cd sub && cat docs/config")).toBe("ask");
    expect(tui("cd sub && cat a.txt | head -1")).toBe("allow");
  });

  it("runs reads that stay in the working directory", () => {
    expect(bash("cat sub/a.txt")).toBe("allow");
    expect(bash("cd sub && cat a.txt | head -1")).toBe("allow");
    expect(bash("cd sub && wc -l < a.txt")).toBe("allow");
    expect(bash("ls sub/docs")).toBe("allow");
    expect(bash("grep -rn x sub")).toBe("allow");
    expect(bash("cd sub && grep -rn x .")).toBe("allow");
    expect(bash("grep -rn --exclude-dir=.git x .")).toBe("allow");
  });
});
