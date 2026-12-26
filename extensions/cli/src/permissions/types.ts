import { ToolCallPreview } from "../tools/types.js";

export type PermissionPolicy = "allow" | "ask" | "exclude";

export type PermissionMode = "normal" | "plan" | "auto";

export interface ToolPermissionPolicy {
  /** The tool name to match against */
  tool: string;
  /** The permission to apply */
  permission: PermissionPolicy;
  /** Optional argument matching patterns. If not specified, applies to all calls to this tool */
  argumentMatches?: Record<string, any>;
  /**
   * "flag" for a rule given on the command line. In a headless run, an allow
   * from anywhere else (the defaults, an agent file) is evaluated strictly:
   * Bash runs only commands terminal-security approves on its own.
   *
   * "default" for a built-in default (defaultPolicies.ts). Its Bash "ask"
   * lets read-only commands run (checkToolPermission); an ask someone wrote
   * still asks.
   */
  origin?: "flag" | "default";
}

export interface ToolPermissions {
  /** Array of permission policies that are evaluated in order */
  policies: ToolPermissionPolicy[];
  /**
   * --readonly: Edit, MultiEdit and Write are excluded and Bash is evaluated
   * strictly, whatever the policies say.
   */
  readonly?: boolean;
  /** Nobody can approve a call (cn -p, cn review, a subagent of either) */
  unattended?: boolean;
  /**
   * --confine-reads, and always in a cn review worker: Read, List, Diff and
   * Search are excluded for a path outside the working directory, whatever
   * the policies say (see readsOutsideWorkingDirectory).
   */
  confineReads?: boolean;
  /**
   * A subagent's tools, whatever the policies say: one in `never`
   * (SUBAGENT_CHILD_EXCLUDED_TOOLS, its definition's disallowedTools) is
   * excluded, and with `only` (its definition's tools) so is every tool not
   * in it
   */
  childTools?: { only?: readonly string[]; never: readonly string[] };
}

/**
 * Reads the tool permissions a session runs with. It is read again for each
 * request and tool call, so a mode switch applies right away.
 */
export type ToolPermissionsSource = () => Promise<ToolPermissions>;

export interface ToolCallRequest {
  name: string;
  arguments: Record<string, any>;
  preview?: ToolCallPreview[];
}

export interface PermissionCheckResult {
  permission: PermissionPolicy;
  /** The policy that matched this tool call */
  matchedPolicy?: ToolPermissionPolicy;
  /** Excluded by confineReads: the call reads outside the working directory */
  outsideWorkingDirectory?: boolean;
}
