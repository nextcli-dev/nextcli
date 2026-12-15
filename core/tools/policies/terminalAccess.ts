import {
  isTrustedTerminalCommand,
  ToolPolicy,
  trustedCommandRulesToRemember,
} from "@continuedev/terminal-security";

import { isSecurityConcernArgument } from "../../indexing/ignore";
import { BuiltInToolNames } from "../builtIn";

export interface TerminalCommandTrust {
  /**
   * isTrustedTerminalCommand accepts the command: every command in it is
   * trusted or approved by the evaluator on its own
   */
  trusted?: boolean;
  /** Rules that would let the command run without asking next time */
  rememberRules?: string[];
}

/**
 * Whether a Run Terminal Command call runs without asking, under the tool's
 * policy: each command is trusted or read-only (isReadOnlyChainCommand), or
 * under Automatic approved by the evaluator; and which rules would cover the
 * rest. A read-only command that names a file the read tools refuse
 * (`cat .env`) isn't. Empty for any other tool or a call without a command.
 * The webview turns an ask into a run when `trusted` is set; it never
 * relaxes an excluded tool or a command the evaluator disables. `cwd` is the
 * folder the command runs in (localTerminalDirectory); without it, a `cd`
 * before another command asks.
 */
export function terminalCommandTrust(
  toolName: string,
  parsedArgs: Record<string, unknown>,
  trustedCommands: readonly string[],
  basePolicy: ToolPolicy,
  cwd?: string,
): TerminalCommandTrust {
  const command = parsedArgs.command;
  if (
    toolName !== BuiltInToolNames.RunTerminalCommand ||
    typeof command !== "string"
  ) {
    return {};
  }
  const options = { cwd, isProtectedPath: isSecurityConcernArgument };
  return {
    trusted: isTrustedTerminalCommand(
      command,
      trustedCommands,
      basePolicy,
      options,
    ),
    rememberRules: trustedCommandRulesToRemember(
      command,
      trustedCommands,
      basePolicy,
      options,
    ),
  };
}
