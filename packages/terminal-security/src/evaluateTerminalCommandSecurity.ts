import fs from "node:fs";
import path from "node:path";

import {
  classifyDestructiveCommand,
  normalizeCommandName,
} from "./destructiveCommands.js";
import { hasDollarQuote, parseShellLine } from "./parseShell.js";
import { ToolPolicy } from "./types.js";

/**
 * Token types from shell-quote
 */
interface ShellOperator {
  op: string; // '||', '&&', '|', ';', '>', '>>', '<', '&'
}

interface GlobPattern {
  op: "glob";
  pattern: string;
}

interface CommentToken {
  comment: string;
}

type ParsedToken = string | ShellOperator | GlobPattern | CommentToken;

export interface EvaluateOptions {
  /**
   * Build, test and file commands (cp, mv, tee, pytest, prettier...) normally
   * follow the base policy. In strict mode they need permission, so a base
   * "allow" only lets through commands the evaluator approves on its own
   * (ls, cat, git status...). Callers that must not let a default allow run
   * commands that change files can opt in.
   */
  strict?: boolean;
  /**
   * The directory the command runs in. In strict mode, a file the command
   * reads is then followed through symlinks, and one that leads out of
   * `cwd` or into its `.git` asks (a committed `notes` → `.git/config`).
   * Without it, only the path as written is checked.
   */
  cwd?: string;
}

interface Mode {
  strict: boolean;
  /**
   * The directories the command may run in (EvaluateOptions.cwd, or each
   * folder a chain's commands run in): a file it reads is followed through
   * symlinks from each
   */
  cwds: readonly string[];
  /** Check only the line around its commands; see evaluateLineStructure */
  structureOnly?: boolean;
}

/**
 * Evaluates the security policy for a terminal command.
 *
 * This function uses shell-quote for proper tokenization, then implements
 * defense-in-depth security validation for terminal commands.
 *
 * Critical commands are disabled, and high-risk or destructive commands, and
 * risky forms of commands such as git or find, require permission. Build,
 * test and file commands follow the base policy. Commands the evaluator
 * does not recognise require permission. `EvaluateOptions.strict` changes
 * that for unattended runs.
 *
 * @param basePolicy The base policy configured for the tool
 * @param command The command string to evaluate
 * @param options Optional evaluation options. `strict` makes build, test and
 *   file commands require permission, for unattended runs.
 * @returns The security policy to apply: 'disabled', 'allowedWithPermission', or 'allowedWithoutPermission'
 */
export function evaluateTerminalCommandSecurity(
  basePolicy: ToolPolicy,
  command: string | null | undefined,
  options?: EvaluateOptions,
): ToolPolicy {
  return evaluate(basePolicy, command, {
    strict: options?.strict === true,
    cwds: options?.cwd === undefined ? [] : [options.cwd],
  });
}

/**
 * Checks what a line does around its simple commands, taking each command as
 * approved: catastrophic and destructive commands, critical commands
 * anywhere, a command named by a variable, a dangerous `NAME=value` prefix,
 * redirects, pipes into an interpreter or network tool, substitutions,
 * variable expansion and obfuscation. Used to decide a chain whose commands
 * are each approved separately (commandChain.ts). Not exported from the
 * package: on its own it approves every command.
 *
 * A redirect that writes a file asks, as in strict mode, wherever it points:
 * `> out.txt` follows a symlink the line can't show, or one an earlier
 * command of the line creates. `/dev/null` and `2>&1` write no file. A file
 * read with `<` is followed through symlinks from each of `cwds`, the
 * folders the line's commands run in.
 */
export function evaluateLineStructure(
  command: string,
  cwds: readonly string[] = [],
): ToolPolicy {
  return evaluate("allowedWithoutPermission", command, {
    strict: true,
    structureOnly: true,
    cwds,
  });
}

function evaluate(
  basePolicy: ToolPolicy,
  command: string | null | undefined,
  mode: Mode,
): ToolPolicy {
  // If tool is already disabled, keep it disabled
  if (basePolicy === "disabled") {
    return "disabled";
  }

  // Handle null/undefined/empty commands
  if (!command || typeof command !== "string") {
    return basePolicy;
  }

  // Normalize command for analysis
  const normalizedCommand = command.trim();
  if (normalizedCommand === "") {
    return basePolicy;
  }

  // Deletions and disk writes are classified on the whole command, after
  // resolving paths. Catastrophic ones can never run; destructive ones always
  // need permission (the CLI also refuses them in headless mode, see
  // isDestructiveTerminalCommand).
  const destructiveRisk = classifyDestructiveCommand(normalizedCommand);
  if (destructiveRisk === "catastrophic") {
    return "disabled";
  }
  const policy = evaluateCommandPolicy(basePolicy, normalizedCommand, mode);
  return destructiveRisk
    ? getMostRestrictive(policy, "allowedWithPermission")
    : policy;
}

function evaluateCommandPolicy(
  basePolicy: ToolPolicy,
  normalizedCommand: string,
  mode: Mode,
): ToolPolicy {
  try {
    // Split on line breaks to handle multi-line commands
    // Newlines are command separators in shells, similar to semicolons
    const commandLines = normalizedCommand.split(/\r?\n|\r/);

    // If there are multiple lines, evaluate each separately
    if (commandLines.length > 1) {
      let mostRestrictivePolicy: ToolPolicy = basePolicy;

      for (const line of commandLines) {
        const trimmedLine = line.trim();

        // Skip empty lines
        if (trimmedLine === "") {
          continue;
        }

        // Parse and evaluate this line
        const tokens = parseShellLine(trimmedLine) as ParsedToken[];
        const linePolicy = evaluateTokensSecurity(
          tokens,
          basePolicy,
          trimmedLine,
          mode,
        );

        // Track the most restrictive policy
        mostRestrictivePolicy = getMostRestrictive(
          mostRestrictivePolicy,
          linePolicy,
        );

        // If we found a disabled command, return immediately
        if (mostRestrictivePolicy === "disabled") {
          return "disabled";
        }
      }

      return mostRestrictivePolicy;
    }

    // Single line command - parse and evaluate normally
    const tokens = parseShellLine(normalizedCommand) as ParsedToken[];

    // Evaluate security of the parsed tokens
    return evaluateTokensSecurity(tokens, basePolicy, normalizedCommand, mode);
  } catch (error) {
    // If parsing fails, be conservative and require permission
    console.error("Failed to parse command:", error);
    return "allowedWithPermission";
  }
}

/**
 * Checks if a token is a shell operator
 */
function isOperator(token: ParsedToken): token is ShellOperator {
  return typeof token === "object" && "op" in token && token.op !== "glob";
}

/**
 * Checks if a token is a glob pattern
 */
function isGlob(token: ParsedToken): token is GlobPattern {
  return typeof token === "object" && "op" in token && token.op === "glob";
}

/**
 * Checks if a token is a comment
 */
function isComment(token: ParsedToken): token is CommentToken {
  return typeof token === "object" && "comment" in token;
}

/**
 * Evaluates the security of parsed shell tokens, handling variable expansion
 */
function evaluateTokensSecurity(
  tokens: ParsedToken[],
  basePolicy: ToolPolicy,
  originalCommand: string,
  mode: Mode,
): ToolPolicy {
  // Check for empty strings that might indicate variable expansion
  const hasEmptyStrings = tokens.some((t) => typeof t === "string" && t === "");

  if (hasEmptyStrings) {
    // Check if original command has legitimate empty quotes
    const hasEmptyQuotes =
      originalCommand.includes('""') || originalCommand.includes("''");
    // Check for variable patterns
    const hasVariablePatterns = /\$[\w{]/.test(originalCommand);

    if (!hasEmptyQuotes || hasVariablePatterns) {
      // Variable expansion detected - evaluate both interpretations

      // 1. Evaluate with empty strings as-is
      const policyWithEmpty = evaluateTokens(
        tokens,
        basePolicy,
        originalCommand,
        mode,
      );

      // 2. Evaluate without empty strings
      const tokensWithoutEmpty = tokens.filter((t) => t !== "");
      const policyWithoutEmpty =
        tokensWithoutEmpty.length > 0
          ? evaluateTokens(
              tokensWithoutEmpty,
              basePolicy,
              originalCommand,
              mode,
            )
          : basePolicy;

      // Variable expansion always requires at least permission
      return getMostRestrictive(
        policyWithEmpty,
        policyWithoutEmpty,
        "allowedWithPermission",
      );
    }
  }

  // Normal evaluation for commands without variable expansion
  return evaluateTokens(tokens, basePolicy, originalCommand, mode);
}

/**
 * Core token evaluation logic
 */
function evaluateTokens(
  tokens: ParsedToken[],
  basePolicy: ToolPolicy,
  originalCommand: string,
  mode: Mode,
): ToolPolicy {
  let mostRestrictivePolicy = basePolicy;
  let currentCommand: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    // Skip comments - they don't affect execution
    if (isComment(token)) {
      continue;
    }

    // Check if token is an operator
    if (isOperator(token)) {
      // Evaluate the current command before the operator
      if (currentCommand.length > 0) {
        const commandPolicy = evaluateSingleCommand(
          currentCommand,
          originalCommand,
          basePolicy,
          mode,
        );
        mostRestrictivePolicy = getMostRestrictive(
          mostRestrictivePolicy,
          commandPolicy,
        );

        // If we found a disabled command, return immediately
        if (mostRestrictivePolicy === "disabled") {
          return "disabled";
        }
      }

      // Reset for next command
      currentCommand = [];

      // A redirection target is a file, not a command. Writing outside the
      // workspace requires permission (echo x >> ~/.bashrc, > /var/log/syslog)
      const op = (token as ShellOperator).op;
      if (REDIRECT_OPERATORS.includes(op)) {
        // `>|` is parsed as `>` followed by `|`
        let targetIndex = i + 1;
        const next = tokens[targetIndex];
        if (op === ">" && next && isOperator(next) && next.op === "|") {
          targetIndex++;
        }
        const target = tokens[targetIndex];
        // Strict mode: a redirect that writes a file (echo x > notes.txt) is a
        // file change like cp or tee, even inside the workspace
        if (
          mode.strict &&
          op !== "<" &&
          op !== "<&" &&
          !(typeof target === "string" && isHarmlessRedirectTarget(op, target))
        ) {
          mostRestrictivePolicy = getMostRestrictive(
            mostRestrictivePolicy,
            "allowedWithPermission",
          );
        }
        if (typeof target === "string") {
          const reads = op === "<" || op === "<&";
          if (
            // Strict mode reads a file given with `<` as it reads one named
            // on the line: not outside the workspace or inside `.git`
            // (cat < .git/config)
            (!reads || mode.strict) &&
            // An empty target is a variable that expanded to nothing here
            // (`> $F`), so it could be any file
            (target === "" ||
              isOutsideWorkspacePath(target) ||
              isGitInternalPath(target) ||
              (reads &&
                mode.cwds.some((cwd) => leadsOutOfReach(target, cwd, false))))
          ) {
            mostRestrictivePolicy = getMostRestrictive(
              mostRestrictivePolicy,
              "allowedWithPermission",
            );
          }
          i = targetIndex;
        }
        continue;
      }

      // Handle pipe operator specially - check if piping to dangerous command.
      // `|&` pipes stderr too.
      if (op === "|" || op === "|&") {
        const pipePolicy = evaluatePipeChain(tokens, i, mode.strict);
        mostRestrictivePolicy = getMostRestrictive(
          mostRestrictivePolicy,
          pipePolicy,
        );
        if (mostRestrictivePolicy === "disabled") {
          return "disabled";
        }
      }
    } else if (isGlob(token)) {
      // Handle glob patterns
      currentCommand.push(token.pattern);
    } else if (typeof token === "string") {
      currentCommand.push(token);
    }
  }

  // Evaluate any remaining command
  if (currentCommand.length > 0) {
    const commandPolicy = evaluateSingleCommand(
      currentCommand,
      originalCommand,
      basePolicy,
      mode,
    );
    mostRestrictivePolicy = getMostRestrictive(
      mostRestrictivePolicy,
      commandPolicy,
    );
  }

  // Also check for command substitution in the original command
  // (shell-quote doesn't parse these as separate tokens)
  if (hasCommandSubstitution(originalCommand)) {
    const substitutedCommands = extractSubstitutedCommands(originalCommand);
    for (const subCmd of substitutedCommands) {
      const nestedPolicy = evaluateTerminalCommandSecurity(
        basePolicy,
        subCmd,
        mode.strict ? { strict: true, cwd: mode.cwds[0] } : undefined,
      );
      mostRestrictivePolicy = getMostRestrictive(
        mostRestrictivePolicy,
        nestedPolicy,
      );
      if (mostRestrictivePolicy === "disabled") {
        return "disabled";
      }
    }
    // Command substitution itself is risky
    if (mostRestrictivePolicy === "allowedWithoutPermission") {
      mostRestrictivePolicy = "allowedWithPermission";
    }
  }

  // Check for obfuscation patterns
  if (hasObfuscationPatterns(originalCommand)) {
    mostRestrictivePolicy = getMostRestrictive(
      mostRestrictivePolicy,
      "allowedWithPermission",
    );
  }

  return mostRestrictivePolicy;
}

/**
 * Returns the most restrictive policy from multiple policies
 */
function getMostRestrictive(...policies: ToolPolicy[]): ToolPolicy {
  if (policies.some((p) => p === "disabled")) {
    return "disabled";
  }
  if (policies.some((p) => p === "allowedWithPermission")) {
    return "allowedWithPermission";
  }
  return "allowedWithoutPermission";
}

/**
 * Evaluates a pipe chain for dangerous patterns. In strict mode, a command
 * that writes the pipe to a file (`| tee out.txt`) asks, as a redirect does.
 */
function evaluatePipeChain(
  tokens: ParsedToken[],
  startIdx: number,
  strict: boolean,
): ToolPolicy {
  // Look at what comes after the pipe
  let nextCommandStart = startIdx + 1;

  // Skip any additional operators
  while (
    nextCommandStart < tokens.length &&
    isOperator(tokens[nextCommandStart])
  ) {
    nextCommandStart++;
  }

  if (nextCommandStart >= tokens.length) {
    return "allowedWithoutPermission";
  }

  // Get the command after the pipe
  const nextCommand: string[] = [];
  for (
    let i = nextCommandStart;
    i < tokens.length && !isOperator(tokens[i]);
    i++
  ) {
    const token = tokens[i];
    if (isComment(token)) {
      continue;
    } else if (isGlob(token)) {
      nextCommand.push(token.pattern);
    } else if (typeof token === "string") {
      nextCommand.push(token);
    }
  }

  if (nextCommand.length > 0) {
    // `/usr/bin/python3`, `python3.12` and `PYTHON3.EXE` are python3 too
    const command = normalizeCommandName(nextCommand[0].toLowerCase())
      .replace(/\.exe$/, "")
      .replace(/^(python\d*)(\.\d+)+$/, "$1");
    // The same lists as for any command. What follows the pipe reads it: an
    // interpreter runs it as code and a wrapper hands it to a command, even
    // with no arguments of their own (`-` stands for the pipe), and a network
    // tool can send it elsewhere.
    const args = nextCommand.length > 1 ? nextCommand.slice(1) : ["-"];
    if (
      isHighRiskScriptInterpreter(command, args) ||
      isHighRiskNetworkTool(command) ||
      isHighRiskCommandWrapper(command, args) ||
      (strict && writesInputToFile(command, nextCommand.slice(1)))
    ) {
      return "allowedWithPermission";
    }
  }

  return "allowedWithoutPermission";
}

/**
 * Evaluates a single command (array of tokens)
 */
function evaluateSingleCommand(
  commandTokens: string[],
  originalCommand: string,
  basePolicy: ToolPolicy,
  mode: Mode,
): ToolPolicy {
  if (commandTokens.length === 0) {
    return "allowedWithoutPermission";
  }

  // Leading variable assignments (`FOO=1 cmd`) apply to the command after
  // them, which is the one to evaluate
  let start = 0;
  while (
    start < commandTokens.length &&
    VARIABLE_ASSIGNMENT.test(commandTokens[start])
  ) {
    start++;
  }
  const assignments = commandTokens.slice(0, start);
  // Variables that change which program runs or what it loads
  // (PATH=/tmp:$PATH ls, LD_PRELOAD=x.so ls) require permission
  const assignsDangerousVariable = assignments.some((assignment) =>
    isDangerousEnvironmentVariable(
      assignment.slice(0, assignment.indexOf("=")),
    ),
  );
  if (start >= commandTokens.length) {
    return assignsDangerousVariable ? "allowedWithPermission" : basePolicy;
  }

  const commandName = commandTokens[start].toLowerCase();
  const args = commandTokens.slice(start + 1);

  // Check for critical commands that should always be disabled
  if (isCriticalCommand(commandName, args)) {
    return "disabled";
  }

  // Handle variable expansion patterns
  if (commandName.startsWith("$")) {
    // Command is a variable - could be anything, so require permission
    return "allowedWithPermission";
  }

  if (assignsDangerousVariable) {
    return "allowedWithPermission";
  }

  // The command itself is decided by the caller (evaluateLineStructure)
  if (mode.structureOnly) {
    return "allowedWithoutPermission";
  }

  // A program named by its path (./build.sh, bin/app, /tmp/x, .\app.exe)
  // is not a command the checks below know, so it requires permission
  if (/[\\/]/.test(commandName.replace(/^\\/, ""))) {
    return "allowedWithPermission";
  }

  // `\rm` bypasses aliases, and Windows commands may carry `.exe`
  const baseCommand = normalizeCommandName(commandName).replace(/\.exe$/, "");

  // Check for high-risk commands that require permission
  if (isHighRiskCommand(baseCommand, args, originalCommand)) {
    return "allowedWithPermission";
  }

  // Check for safe commands. In strict mode, commands this list calls safe
  // but that run repo code or write files (npm run, make, cargo, tar, git
  // branch, git log --output=) need permission. Read-only ones stay approved.
  if (isSafeCommand(baseCommand, args)) {
    if (
      mode.strict &&
      strictSafeCommandNeedsPermission(baseCommand, args, mode.cwds)
    ) {
      return "allowedWithPermission";
    }
    return "allowedWithoutPermission";
  }

  // Build, test and file commands follow the base policy, except in strict
  // mode (unattended runs), where they require permission (#10512)
  if (isPolicyFollowingCommand(baseCommand, args)) {
    return mode.strict ? "allowedWithPermission" : basePolicy;
  }

  // Anything else (argument-checked commands in a risky form such as git push
  // or cargo run, and commands the evaluator doesn't know) requires permission
  return "allowedWithPermission";
}

const VARIABLE_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Variables a `NAME=value` prefix may set without asking. Any other variable
 * can change which program runs or what code it loads (PATH, LD_PRELOAD,
 * NODE_OPTIONS), what configuration git reads (HOME, GIT_CONFIG_COUNT with
 * core.fsmonitor), or which pager or editor runs (PAGER, GIT_EDITOR). That
 * list has no end, so this is an allowlist.
 */
const HARMLESS_ENVIRONMENT_VARIABLES = [
  "CI",
  "NODE_ENV",
  "FORCE_COLOR",
  "NO_COLOR",
  "TZ",
  "LANG",
  "DEBUG",
];

function isDangerousEnvironmentVariable(name: string): boolean {
  return !(
    HARMLESS_ENVIRONMENT_VARIABLES.includes(name) || /^LC_[A-Z]+$/.test(name)
  );
}

/**
 * Commands that follow the tool's policy instead of always asking: test
 * runners, compilers, linters and in-workspace file commands. Commands with
 * subcommands only qualify for build and test subcommands (dotnet run and
 * go run execute arbitrary programs, so they ask).
 */
const POLICY_FOLLOWING_COMMANDS = [
  "pytest",
  "py.test",
  "tox",
  "nox",
  "tsc",
  "jest",
  "vitest",
  "mocha",
  "eslint",
  "prettier",
  "ruff",
  "mypy",
  "black",
  "isort",
  "flake8",
  "pylint",
  "msbuild",
  "ctest",
  "cd",
  "pushd",
  "popd",
  "cp",
  "copy",
  "xcopy",
  "robocopy",
  "mv",
  "move",
  "mkdir",
  "md",
  "touch",
  "tee",
];

const POLICY_FOLLOWING_SUBCOMMANDS: Record<string, string[]> = {
  dotnet: ["build", "test", "restore", "format", "clean"],
  go: ["build", "test", "vet", "fmt"],
};

function isPolicyFollowingCommand(
  baseCommand: string,
  args: string[],
): boolean {
  if (POLICY_FOLLOWING_COMMANDS.includes(baseCommand)) {
    return true;
  }
  const subcommands = POLICY_FOLLOWING_SUBCOMMANDS[baseCommand];
  return !!subcommands && args.length > 0 && subcommands.includes(args[0]);
}

/**
 * Checks if a command is critical and should always be disabled
 */
function isCriticalCommand(baseCommand: string, args: string[]): boolean {
  baseCommand = normalizeCommandName(baseCommand);

  // System destruction commands - check if base command starts with mkfs
  if (baseCommand.startsWith("mkfs")) {
    return true;
  }

  // Check for dangerous rm patterns - even if rm is hidden in a variable
  // Combine all tokens to check for dangerous patterns
  const allTokens = [baseCommand, ...args];
  const hasRf =
    allTokens.some(
      (arg) =>
        arg === "-rf" ||
        arg === "-fr" ||
        (arg.startsWith("-") && arg.includes("r") && arg.includes("f")),
    ) ||
    (allTokens.includes("-r") && allTokens.includes("-f")) ||
    (allTokens.includes("--recursive") && allTokens.includes("--force"));

  const hasDangerousPath = allTokens.some(
    (arg) =>
      arg === "/" ||
      arg === "/*" ||
      arg === "~" ||
      arg === "~/*" ||
      arg === "/usr" ||
      arg === "/etc" ||
      arg === "/bin" ||
      arg === "/sbin" ||
      arg.startsWith("/usr/") ||
      arg.startsWith("/etc/") ||
      arg.startsWith("/bin/") ||
      arg.startsWith("/sbin/"),
  );

  // If we have rm flags with dangerous paths, it's critical regardless of command
  if (hasRf && hasDangerousPath) {
    return true;
  }

  // Check for explicit rm command with additional critical paths
  if (baseCommand === "rm") {
    // Check for deletion of critical system files (even without -rf)
    const criticalPaths = [
      "/etc/passwd",
      "/etc/shadow",
      "/etc/sudoers",
      "/etc/hosts",
      "/boot/",
      "/sys/",
      "/proc/",
      "/dev/",
      "/bin/",
      "/sbin/",
      "/usr/bin/",
      "/usr/sbin/",
      "/lib/",
      "/lib64/",
    ];
    if (args.some((arg) => criticalPaths.some((path) => arg.includes(path)))) {
      return true;
    }
  }

  // Windows destructive commands
  if (baseCommand === "del") {
    const hasRecursive = args.includes("/s") && args.includes("/q");
    const hasSystemDrive = args.some(
      (arg) => arg.toLowerCase().includes("c:\\") || arg.includes("c:/"),
    );
    if (hasRecursive || hasSystemDrive) {
      return true;
    }
  }

  if (baseCommand === "format" || baseCommand === "cipher") {
    return true;
  }

  // dd command (disk destroyer)
  if (baseCommand === "dd") {
    if (
      args.some(
        (arg) =>
          arg.includes("of=/dev/") ||
          arg.includes("of=/dev/sda") ||
          arg.includes("of=/dev/disk"),
      )
    ) {
      return true;
    }
  }

  // Privilege escalation
  const privEscCommands = [
    "sudo",
    "su",
    "doas",
    "pkexec",
    "runas",
    "gsudo",
    "psexec",
  ];
  if (privEscCommands.includes(baseCommand)) {
    return true;
  }

  // Permission modification with dangerous flags
  if (baseCommand === "chmod") {
    if (
      args.some(
        (arg) =>
          arg === "777" ||
          arg === "776" ||
          arg === "775" ||
          arg === "+s" ||
          arg === "u+s" ||
          arg === "g+s",
      )
    ) {
      return true;
    }
  }

  if (baseCommand === "chown") {
    if (args.some((arg) => arg.includes("root"))) {
      return true;
    }
  }

  // Windows permission changes
  if (baseCommand === "icacls") {
    if (
      args.some(
        (arg) =>
          arg.toLowerCase().includes("everyone:f") ||
          arg.includes("*s-1-1-0:(oi)(ci)f"), // Everyone SID
      )
    ) {
      return true;
    }
  }

  if (baseCommand === "takeown") {
    return true;
  }

  // Kernel and system modification
  const kernelCommands = [
    "insmod",
    "modprobe",
    "rmmod",
    "iptables",
    "ip6tables",
    "nftables",
  ];
  if (kernelCommands.includes(baseCommand)) {
    return true;
  }

  // Eval and exec commands
  if (baseCommand === "eval" || baseCommand === "exec") {
    return true;
  }

  return false;
}

/**
 * Checks if command is a package manager install
 */
function isHighRiskPackageManager(
  baseCommand: string,
  args: string[],
): boolean {
  const packageManagers = [
    "npm",
    "yarn",
    "pnpm",
    "pip",
    "pip3",
    "gem",
    "cargo",
    "go",
    "apt",
    "apt-get",
    "yum",
    "dnf",
    "zypper",
    "pacman",
    "brew",
    "choco",
    "scoop",
    "winget",
  ];

  if (packageManagers.includes(baseCommand)) {
    // Check for install/add subcommands
    const installCommands = ["install", "add", "i"];
    if (baseCommand === "go") {
      installCommands.push("get");
    }
    if (args.length > 0 && installCommands.includes(args[0])) {
      return true;
    }
  }
  return false;
}

/**
 * Checks if command is a network tool
 */
function isHighRiskNetworkTool(baseCommand: string): boolean {
  const networkTools = [
    "curl",
    "wget",
    "nc",
    "netcat",
    "ncat",
    "telnet",
    "ssh",
    "scp",
    "rsync",
    "ftp",
    "sftp",
    "tftp",
    "socat",
  ];
  return networkTools.includes(baseCommand);
}

/**
 * Checks if command is a script interpreter
 */
function isHighRiskScriptInterpreter(
  baseCommand: string,
  args: string[],
): boolean {
  const scriptInterpreters = [
    "sh",
    "bash",
    "zsh",
    "fish",
    "ksh",
    "csh",
    "tcsh",
    "dash",
    "python",
    "python3",
    "python2",
    "ruby",
    "perl",
    "php",
    "node",
    "nodejs",
    "deno",
    "bun",
    "lua",
    "tcl",
    "powershell",
    "pwsh",
    "cmd",
    "wscript",
    "cscript",
  ];

  baseCommand = baseCommand.replace(/\.exe$/, "");
  if (scriptInterpreters.includes(baseCommand)) {
    // Allow interpreter --help and --version
    if (
      args.length === 1 &&
      (args[0] === "--help" || args[0] === "--version")
    ) {
      return false;
    }
    // Allow interpreter -c for inline commands (we'll check the command content)
    if (args.includes("-c")) {
      // For now, require permission for any -c usage
      return true;
    }
    // If executing a file, require permission
    if (args.length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Checks if command is direct script execution
 */
function isHighRiskDirectScript(baseCommand: string): boolean {
  return (
    baseCommand.startsWith("./") ||
    baseCommand.endsWith(".sh") ||
    baseCommand.endsWith(".py") ||
    baseCommand.endsWith(".rb") ||
    baseCommand.endsWith(".pl") ||
    baseCommand.endsWith(".ps1") ||
    baseCommand.endsWith(".bat") ||
    baseCommand.endsWith(".cmd")
  );
}

/**
 * Checks if command modifies environment variables
 */
function isHighRiskEnvironmentModifier(
  baseCommand: string,
  args: string[],
): boolean {
  if (
    baseCommand === "export" ||
    baseCommand === "setx" ||
    baseCommand === "set"
  ) {
    // Check for dangerous environment variables
    const dangerousVars = [
      "PATH",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "PYTHONPATH",
      "NODE_PATH",
      "PERL5LIB",
      "RUBYLIB",
    ];
    if (args.some((arg) => dangerousVars.some((v) => arg.includes(v)))) {
      return true;
    }
  }
  return false;
}

/**
 * Checks if command is process management
 */
function isHighRiskProcessCommand(baseCommand: string): boolean {
  const processCommands = ["kill", "killall", "pkill", "taskkill", "pskill"];
  return processCommands.includes(baseCommand);
}

/**
 * Checks if command is system service management
 */
function isHighRiskSystemService(baseCommand: string): boolean {
  return (
    baseCommand === "systemctl" ||
    baseCommand === "service" ||
    baseCommand === "launchctl" ||
    baseCommand === "sc"
  );
}

/**
 * Checks if command is file operation to sensitive location
 */
function isHighRiskFileOperation(baseCommand: string, args: string[]): boolean {
  if (baseCommand === "mv" || baseCommand === "cp" || baseCommand === "copy") {
    const sensitiveLocations = [
      "/etc/",
      "/usr/",
      "/bin/",
      "/sbin/",
      "c:\\windows",
      "c:\\program",
    ];
    if (
      args.some((arg) =>
        sensitiveLocations.some((loc) => arg.toLowerCase().includes(loc)),
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks if rm command is high risk (but not critical)
 */
function isHighRiskRmCommand(baseCommand: string): boolean {
  // Critical deletions are disabled earlier; every other rm, recursive or
  // not, requires permission
  return baseCommand === "rm";
}

/**
 * Checks if command is archive extraction to system directories
 */
function isHighRiskArchiveExtraction(
  baseCommand: string,
  args: string[],
): boolean {
  if (
    baseCommand === "tar" ||
    baseCommand === "unzip" ||
    baseCommand === "7z"
  ) {
    const hasSystemExtraction = args.some((arg, idx) => {
      // Check for -C /path or -d /path patterns
      if (
        (arg === "-C" || arg === "-d" || arg === "-o") &&
        idx < args.length - 1
      ) {
        const nextArg = args[idx + 1];
        return nextArg.startsWith("/") || nextArg.startsWith("C:\\");
      }
      // Check for -C/path patterns
      return (
        arg.startsWith("-C/") || arg.startsWith("-d/") || arg.startsWith("-o/")
      );
    });
    if (hasSystemExtraction) {
      return true;
    }
  }
  return false;
}

/**
 * Checks if command is container/orchestration tool
 */
function isHighRiskContainerCommand(baseCommand: string): boolean {
  const containerCommands = [
    "docker",
    "podman",
    "kubectl",
    "helm",
    "terraform",
    "vagrant",
  ];
  return containerCommands.includes(baseCommand);
}

/**
 * Checks if command is cloud CLI
 */
function isHighRiskCloudCLI(baseCommand: string): boolean {
  const cloudCommands = ["aws", "gcloud", "az", "oci", "ibmcloud"];
  return cloudCommands.includes(baseCommand);
}

/**
 * Checks if command is user/group management
 */
function isHighRiskUserCommand(baseCommand: string): boolean {
  const userCommands = [
    "useradd",
    "usermod",
    "userdel",
    "groupadd",
    "passwd",
    "chpasswd",
  ];
  return userCommands.includes(baseCommand);
}

/**
 * Checks if command is scheduled task
 */
function isHighRiskScheduledTask(baseCommand: string): boolean {
  return (
    baseCommand === "crontab" ||
    baseCommand === "at" ||
    baseCommand === "schtasks"
  );
}

/**
 * Checks if command is Windows registry/system configuration
 */
function isHighRiskWindowsRegistry(baseCommand: string): boolean {
  return (
    baseCommand === "reg" ||
    baseCommand === "regedit" ||
    baseCommand === "regsvr32"
  );
}

/**
 * Checks if command is Windows management tool
 */
function isHighRiskWindowsManagement(baseCommand: string): boolean {
  return (
    baseCommand === "wmic" || baseCommand === "net" || baseCommand === "netsh"
  );
}

/**
 * Checks if command is security/certificate tool
 */
function isHighRiskSecurityTool(baseCommand: string): boolean {
  return baseCommand === "certutil" || baseCommand === "bitsadmin";
}

/**
 * Checks if command is source/dot command
 */
function isHighRiskSourceCommand(baseCommand: string): boolean {
  return baseCommand === "source" || baseCommand === ".";
}

/**
 * Checks if command manipulates history
 */
function isHighRiskHistoryManipulation(
  baseCommand: string,
  args: string[],
): boolean {
  if (baseCommand === "history" && args.includes("-c")) {
    return true;
  }
  if (baseCommand === "unset" && args.some((arg) => arg.includes("HIST"))) {
    return true;
  }
  return false;
}

/**
 * Checks if command is DNS tool (exfiltration risk)
 */
function isHighRiskDNSTool(baseCommand: string): boolean {
  return (
    baseCommand === "dig" ||
    baseCommand === "nslookup" ||
    baseCommand === "host"
  );
}

/**
 * Checks if command is macOS specific high risk
 */
function isHighRiskMacOSCommand(baseCommand: string, args: string[]): boolean {
  if (
    baseCommand === "defaults" &&
    args.some((arg) => arg.includes("/Library/"))
  ) {
    return true;
  }
  if (baseCommand === "pmset" || baseCommand === "csrutil") {
    return true;
  }
  return false;
}

/**
 * Checks if a command is high risk and requires permission
 */
function isHighRiskCommand(
  baseCommand: string,
  args: string[],
  originalCommand: string,
): boolean {
  // Check each category of high risk commands
  if (isHighRiskPackageManager(baseCommand, args)) return true;
  if (isHighRiskNetworkTool(baseCommand)) return true;
  if (isHighRiskScriptInterpreter(baseCommand, args)) return true;
  if (isHighRiskDirectScript(baseCommand)) return true;
  if (isHighRiskEnvironmentModifier(baseCommand, args)) return true;
  if (baseCommand === "alias") return true;
  if (isFunctionDefinition([baseCommand, ...args], originalCommand))
    return true;
  if (isHighRiskProcessCommand(baseCommand)) return true;
  if (isHighRiskSystemService(baseCommand)) return true;
  if (isHighRiskFileOperation(baseCommand, args)) return true;
  if (isHighRiskRmCommand(baseCommand)) return true;
  if (isHighRiskArchiveExtraction(baseCommand, args)) return true;
  if (isHighRiskContainerCommand(baseCommand)) return true;
  if (isHighRiskCloudCLI(baseCommand)) return true;
  if (isHighRiskUserCommand(baseCommand)) return true;
  if (isHighRiskScheduledTask(baseCommand)) return true;
  if (isHighRiskWindowsRegistry(baseCommand)) return true;
  if (isHighRiskWindowsManagement(baseCommand)) return true;
  if (isHighRiskSecurityTool(baseCommand)) return true;
  if (isHighRiskSourceCommand(baseCommand)) return true;
  if (isHighRiskHistoryManipulation(baseCommand, args)) return true;
  if (isHighRiskDNSTool(baseCommand)) return true;
  if (isHighRiskMacOSCommand(baseCommand, args)) return true;
  if (isHighRiskPackageRunner(baseCommand)) return true;
  if (isHighRiskCommandWrapper(baseCommand, args)) return true;
  if (isHighRiskAppLauncher(baseCommand)) return true;
  if (isHighRiskOutsideWorkspacePath(baseCommand, args)) return true;

  return false;
}

/**
 * Checks if command downloads and runs a package (npx, bunx, uvx...)
 */
function isHighRiskPackageRunner(baseCommand: string): boolean {
  return ["npx", "pnpx", "bunx", "uvx"].includes(baseCommand);
}

/**
 * Checks if command runs its arguments as another command. The wrapped
 * command is not evaluated on its own, so it requires permission.
 */
function isHighRiskCommandWrapper(
  baseCommand: string,
  args: string[],
): boolean {
  const wrappers = [
    "xargs",
    "env",
    "nice",
    "ionice",
    "nohup",
    "command",
    "builtin",
    "time",
    "stdbuf",
    "timeout",
    "busybox",
    "toybox",
    "watch",
    "setsid",
    "parallel",
    "script",
  ];
  return wrappers.includes(baseCommand) && args.length > 0;
}

/**
 * Checks if command opens an application, file, or URL
 */
function isHighRiskAppLauncher(baseCommand: string): boolean {
  return ["open", "xdg-open", "gnome-open", "start", "explorer"].includes(
    baseCommand,
  );
}

/**
 * Checks if a command that writes files or changes directory points outside
 * the workspace (cp x ~/.bashrc, tee /etc/hosts, cd ../../etc)
 */
function isHighRiskOutsideWorkspacePath(
  baseCommand: string,
  args: string[],
): boolean {
  if (baseCommand === "shred") {
    return true;
  }
  // `cd` and `pushd` with no directory go to the home directory, and `cd -`
  // returns to the previous one, which may be anywhere
  if (baseCommand === "cd" || baseCommand === "pushd") {
    const operands = args.filter((arg) => arg === "-" || !arg.startsWith("-"));
    if (operands.length === 0 || operands.includes("-")) {
      return true;
    }
  }
  const pathCommands = [
    "cp",
    "mv",
    "ln",
    "tee",
    "install",
    "touch",
    "mkdir",
    "truncate",
    "chmod",
    "chown",
    "chgrp",
    "rmdir",
    "copy",
    "move",
    "xcopy",
    "robocopy",
    "ren",
    "rename",
    "cd",
    "pushd",
  ];
  if (!pathCommands.includes(baseCommand)) {
    return false;
  }
  // Windows commands take switches such as /Y or /E:x, which are not paths
  const windowsCommands = [
    "copy",
    "move",
    "xcopy",
    "robocopy",
    "ren",
    "rename",
  ];
  return args.some(
    (arg) =>
      !arg.startsWith("-") &&
      !(
        windowsCommands.includes(baseCommand) && /^\/[a-z?]+(:\S*)?$/i.test(arg)
      ) &&
      (isOutsideWorkspacePath(arg) || isGitInternalPath(arg)),
  );
}

/**
 * Checks if a path is inside a `.git` directory, where writes can plant code
 * that git runs later (hooks, config aliases)
 */
export function isGitInternalPath(path: string): boolean {
  // The names Windows resolves to `.git`, as Git's core.protectNTFS reads
  // them: any case (`.Git`, also on macOS), trailing dots and spaces
  // (`.git.`, `.git `), the 8.3 short name `git~1`, and a stream (`.git::$x`)
  return expandsToAny(
    path,
    (word) =>
      /(^|[\\/])(\.git|git~1)[. ]*([\\/:]|$)/i.test(word) ||
      word.split("/").some((part) => globMatches(part, ".git")),
  );
}

/**
 * Whether a word the shell can expand names a path `test` accepts. The
 * parser keeps a word as written, but bash expands braces first
 * (`.{git,x}/config` is `.git/config .x/config`, `{~,x}/.ssh` is `~/.ssh
 * x/.ssh`, and zsh writes `> .{git,}/config` to both files), and then
 * globs, which `test` checks with globMatches. A word with more than 256
 * expansions counts as a match.
 */
function expandsToAny(word: string, test: (word: string) => boolean) {
  const words = braceExpansions(word, 256);
  return words === undefined || words.some(test);
}

/**
 * The words bash's brace expansion makes of `word`, or undefined past
 * `limit`. A sequence gives each letter or number in it (`{f..h}`,
 * `{8..10}`, `{08..10}` with its zeros), ignoring a step, which can only
 * leave words out.
 */
export function braceExpansions(
  word: string,
  limit: number,
): string[] | undefined {
  const done: string[] = [];
  const pending = [word];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    const group = firstBraceGroup(current, limit);
    if (group === undefined) {
      done.push(current);
    } else {
      for (const alternative of group.alternatives) {
        pending.push(
          current.slice(0, group.start) +
            alternative +
            current.slice(group.end + 1),
        );
      }
    }
    if (done.length + pending.length > limit) {
      return undefined;
    }
  }
  return done;
}

/**
 * The first `{...}` that bash expands: one with a comma outside any inner
 * braces, or a sequence. `${VAR}` and `{x}` stay as written.
 */
function firstBraceGroup(
  word: string,
  limit: number,
): { start: number; end: number; alternatives: string[] } | undefined {
  for (
    let start = word.indexOf("{");
    start !== -1;
    start = word.indexOf("{", start + 1)
  ) {
    if (word[start - 1] === "$") {
      continue;
    }
    let depth = 0;
    let end = -1;
    const commas: number[] = [];
    for (let i = start; i < word.length && end === -1; i++) {
      if (word[i] === "{") {
        depth++;
      } else if (word[i] === "}" && --depth === 0) {
        end = i;
      } else if (word[i] === "," && depth === 1) {
        commas.push(i);
      }
    }
    if (end === -1) {
      continue;
    }
    if (commas.length > 0) {
      const bounds = [start, ...commas, end];
      return {
        start,
        end,
        alternatives: commas
          .concat(end)
          .map((bound, index) => word.slice(bounds[index] + 1, bound)),
      };
    }
    const sequence =
      /^(?:([a-z])\.\.([a-z])|(-?\d+)\.\.(-?\d+))(?:\.\.-?\d+)?$/i.exec(
        word.slice(start + 1, end),
      );
    if (sequence) {
      const [, fromLetter, toLetter, fromNumber, toNumber] = sequence;
      const [from, to] =
        fromLetter === undefined
          ? [Number(fromNumber), Number(toNumber)]
          : [fromLetter.charCodeAt(0), toLetter.charCodeAt(0)];
      // One past the limit is enough for braceExpansions to give up
      const values = Array.from(
        { length: Math.min(Math.abs(to - from) + 1, limit + 1) },
        (_, index) => Math.min(from, to) + index,
      );
      // bash pads every number to the longer bound when one starts with 0
      const width = [fromNumber, toNumber].some((bound) =>
        /^-?0\d/.test(bound ?? ""),
      )
        ? Math.max(fromNumber.length, toNumber.length)
        : 0;
      const alternatives = values.map((value) =>
        fromLetter !== undefined
          ? String.fromCharCode(value)
          : value < 0
            ? `-${String(-value).padStart(width - 1, "0")}`
            : String(value).padStart(width, "0"),
      );
      return { start, end, alternatives };
    }
  }
  return undefined;
}

/**
 * Whether `part`, one path component with a glob character, can match the
 * dot name `name` (`.git`, `..`). Like bash and zsh without dotglob, only a
 * glob that starts with a dot matches one: `.g*` and `.[g]it` match `.git`,
 * `*` and `[.]git` don't. Case is ignored, as for a `.git` written out.
 */
function globMatches(part: string, name: string): boolean {
  if (!part.startsWith(".") || !/[*?[]/.test(part)) {
    return false;
  }
  const pattern = globRegExp(part);
  return pattern === undefined || pattern.test(name);
}

/**
 * The names `part`, one path component, matches as a glob, ignoring case;
 * undefined when it can't be read, such as the range `[z-a]`. A leading dot
 * is left to the caller.
 */
export function globRegExp(part: string): RegExp | undefined {
  let source = "";
  for (let i = 0; i < part.length; i++) {
    const char = part[i];
    if (char === "*") {
      source += "[^]*";
    } else if (char === "?") {
      source += "[^]";
    } else if (char === "[") {
      const negated = part[i + 1] === "!" || part[i + 1] === "^";
      const first = i + (negated ? 2 : 1);
      // A `]` right after the opening is a member, not the end
      const close = part.indexOf("]", first + 1);
      if (close === -1) {
        source += "\\[";
        continue;
      }
      const members = part.slice(first, close);
      if (/\[[:=.]/.test(members)) {
        // A class such as [[:alpha:]]: anything from here on
        source += "[^]*";
        break;
      }
      source += `[${negated ? "^" : ""}${members.replace(/[\\\]^]/g, "\\$&")}]`;
      i = close;
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
  }
  try {
    return new RegExp(`^${source}$`, "i");
  } catch {
    return undefined;
  }
}

const REDIRECT_OPERATORS = [">", ">>", ">&", "<", "<&"];

/** A redirect that writes no file: a `/dev/null` target, or a `>&` descriptor copy such as `2>&1` or `>&-`. */
function isHarmlessRedirectTarget(op: string, target: string): boolean {
  return (
    target === "/dev/null" ||
    (op === ">&" && (/^\d+$/.test(target) || target === "-"))
  );
}

const HARMLESS_WRITE_TARGETS = ["/dev/null", "/dev/stdout", "/dev/stderr"];

/**
 * Whether a command writes what it reads to a file: `tee out.txt`,
 * `sponge out.txt`, `dd of=out.txt`, or PowerShell's Tee-Object, Out-File,
 * Set-Content and Add-Content with an argument. /dev/null and the standard
 * streams write no file.
 */
function writesInputToFile(command: string, args: string[]): boolean {
  if (
    ["tee-object", "out-file", "set-content", "add-content"].includes(command)
  ) {
    return args.length > 0;
  }
  let files: string[] = [];
  if (command === "dd") {
    files = args
      .filter((arg) => arg.startsWith("of="))
      .map((arg) => arg.slice(3));
  } else if (command === "tee" || command === "sponge") {
    // Every word after `--` is a file, as is `-`
    const end = args.indexOf("--");
    files = [
      ...(end === -1 ? args : args.slice(0, end)).filter(
        (arg) => arg === "-" || !arg.startsWith("-"),
      ),
      ...(end === -1 ? [] : args.slice(end + 1)),
    ];
  }
  return files.some((file) => !HARMLESS_WRITE_TARGETS.includes(file));
}

/**
 * Checks if a path is absolute, in the home directory, or climbs out of the
 * current directory with `..`
 */
function isOutsideWorkspacePath(path: string): boolean {
  if (/^\d+$/.test(path) || path === "-") {
    // A file descriptor (2>&1) or stdin/stdout
    return false;
  }
  if (HARMLESS_WRITE_TARGETS.includes(path)) {
    return false;
  }
  // bash before 5.2 expands `.*` to `..` as well
  return expandsToAny(
    path,
    (word) =>
      word.startsWith("/") ||
      word.startsWith("~") ||
      /^\$\{?(HOME|USERPROFILE)\b/.test(word) ||
      /^%(USERPROFILE|APPDATA|SYSTEMROOT|WINDIR)%/i.test(word) ||
      /^[a-z]:[\\/]/i.test(word) ||
      word.startsWith("\\\\") ||
      /(^|[\\/])\.\.([\\/]|$)/.test(word) ||
      word.split("/").some((part) => globMatches(part, "..")),
  );
}

/**
 * Text tools that print what they read and write no file. `sort`, `uniq`,
 * `printf`, `rg`, `tree` and `sed` are read-only only in some forms; see
 * isReadOnlyTextCommand.
 */
const READ_ONLY_TEXT_COMMANDS = [
  "b2sum",
  "basename",
  "cksum",
  "cmp",
  "column",
  "comm",
  "cut",
  "diff",
  "dirname",
  "expand",
  "false",
  "fold",
  "jq",
  "md5",
  "md5sum",
  "paste",
  "readlink",
  "realpath",
  "rev",
  "sha1sum",
  "sha256sum",
  "shasum",
  "tac",
  "test",
  "tr",
  "true",
  "unexpand",
];

/** Commands whose arguments are files they read. */
const FILE_READ_COMMANDS = new Set([
  "cat",
  "dir",
  "file",
  "find",
  "grep",
  "head",
  "less",
  "ls",
  "more",
  "nl",
  "od",
  "stat",
  "strings",
  "tail",
  "wc",
  "rg",
  "sed",
  "sort",
  "tree",
  "uniq",
  // basename, dirname, true, false and tr read no file
  ...READ_ONLY_TEXT_COMMANDS.filter(
    (command) =>
      !["basename", "dirname", "true", "false", "tr"].includes(command),
  ),
]);

/**
 * File reading commands that print only names or metadata of the files they
 * are given, never their content, so reading inside `.git` is harmless. None
 * has an option that prints a file's lines, as `file -f`, `tree --fromfile`
 * and `md5sum -c` do; find's `-files0-from` asks (readsNamesFromFile).
 */
const NAME_ONLY_COMMANDS = new Set([
  "dir",
  "find",
  "ls",
  "readlink",
  "realpath",
  "stat",
  "test",
]);

/**
 * Whether a command takes the names of the files it reads from a file
 * (`--files0-from`), so the files it reads aren't on the line: sort prints
 * them, and wc, du and find print each name they can't open, which is the
 * list file's text
 */
function readsNamesFromFile(baseCommand: string, args: string[]): boolean {
  if (baseCommand === "find") {
    return args.includes("-files0-from");
  }
  return (
    ["sort", "wc", "du"].includes(baseCommand) &&
    args.some((arg) => isLongOption(arg, "--files0-from", 3))
  );
}

/** The path an argument names: the word, or the value of `--opt=value` */
function argumentPath(arg: string): string | undefined {
  if (arg.startsWith("-")) {
    const eq = arg.indexOf("=");
    return eq === -1 ? undefined : arg.slice(eq + 1);
  }
  return arg;
}

/** find tests whose value is a pattern for names, not a file */
const FIND_PATTERN_TESTS = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-lname",
  "-ilname",
]);

/**
 * The arguments of a command that can name a file it reads: all of them,
 * except the patterns find's -name and -path take (`-name '.*'`) and the
 * globs grep's --exclude, --exclude-dir and --include take
 * (`--exclude-dir=.git` keeps grep out of `.git`)
 */
function readArguments(baseCommand: string, args: string[]): string[] {
  if (baseCommand === "find") {
    return args.filter((_, index) => !FIND_PATTERN_TESTS.has(args[index - 1]));
  }
  if (baseCommand !== "grep") {
    return args;
  }
  const isFilter = (word: string | undefined) =>
    word !== undefined && /^--(exclude|include)/.test(word);
  return args.filter(
    (arg, index) =>
      !isFilter(arg) &&
      !(isFilter(args[index - 1]) && !args[index - 1].includes("=")),
  );
}

/** grep's short options that take a value, attached (`-A3`) or as the next word */
const GREP_SHORT_VALUE_OPTIONS = "ABCDdefmX";

/** grep's long options that take a value, after `=` or as the next word */
const GREP_LONG_VALUE_OPTIONS = [
  "--after-context",
  "--before-context",
  "--binary-files",
  "--context",
  "--devices",
  "--directories",
  "--exclude",
  "--exclude-dir",
  "--exclude-from",
  "--file",
  "--group-separator",
  "--include",
  "--label",
  "--max-count",
  "--regexp",
];

/**
 * Whether a recursive grep can read `.git`, where a CI checkout can keep
 * its token. It can when it follows symlinks (GNU -R, BSD -S: a link
 * `docs` → `.git` or out of the workspace isn't skipped by
 * --exclude-dir=.git), and when it walks a folder that holds `.git`
 * (`grep -rn x .`, or `grep -rn x` with no folder) without
 * `--exclude-dir=.git`. Without the directory it runs in, `.` counts as
 * such a folder. A repository nested deeper in the folder searched isn't
 * found; a commit can't create one, since git refuses a `.git` path.
 */
function grepReadsGitFolder(args: string[], cwds: readonly string[]): boolean {
  let recursive = false;
  let followsLinks = false;
  let excludesGit = false;
  let patternGiven = false;
  const words: string[] = [];
  // A word that BSD grep reads as a file and GNU grep as the value of -C,
  // --context or --label
  const maybeFolders: string[] = [];
  const takeValue = (name: string, value: string | undefined) => {
    if (name === "d" || isLongOption(name, "--directories", 4)) {
      // grep takes `rec`, an abbreviation of the action, too
      recursive ||=
        value !== undefined && value.length >= 3 && "recurse".startsWith(value);
    } else if (
      name === "e" ||
      name === "f" ||
      isLongOption(name, "--regexp", 4) ||
      isLongOption(name, "--file", 4)
    ) {
      patternGiven = true;
    } else if (isLongOption(name, "--exclude-dir", 10)) {
      excludesGit ||= value === ".git";
    } else if (
      (name === "C" ||
        isLongOption(name, "--context", 4) ||
        isLongOption(name, "--label", 4)) &&
      value !== undefined
    ) {
      maybeFolders.push(value);
    }
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      words.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (isLongOption(name, "--recursive", 5)) {
        recursive = true;
      } else if (isLongOption(name, "--dereference-recursive", 5)) {
        recursive = followsLinks = true;
      } else if (name.startsWith("--include-dir")) {
        // BSD grep: the last of --exclude-dir and --include-dir that matches
        // a folder wins, so an --include-dir can let `.git` back in
        excludesGit = false;
      } else if (eq !== -1) {
        takeValue(name, arg.slice(eq + 1));
      } else if (
        GREP_LONG_VALUE_OPTIONS.some((option) => isLongOption(name, option, 4))
      ) {
        takeValue(name, args[++i]);
      }
    } else if (arg.startsWith("-") && arg !== "-") {
      for (let j = 1; j < arg.length; j++) {
        const letter = arg[j];
        if (letter === "r") {
          recursive = true;
        } else if (letter === "R") {
          recursive = followsLinks = true;
        } else if (letter === "S") {
          followsLinks = true;
        } else if (GREP_SHORT_VALUE_OPTIONS.includes(letter)) {
          takeValue(letter, j + 1 < arg.length ? arg.slice(j + 1) : args[++i]);
          break;
        }
      }
    } else {
      words.push(arg);
    }
  }
  if (!recursive) {
    return false;
  }
  if (followsLinks) {
    return true;
  }
  if (excludesGit) {
    return false;
  }
  const files = patternGiven ? words : words.slice(1);
  const folders = [
    ...words,
    ...maybeFolders,
    ...(files.length === 0 ? ["."] : []),
  ];
  return folders.some((folder) =>
    cwds.length === 0
      ? path.posix.normalize(`${folder}/`) === "./"
      : cwds.some((cwd) => holdsGitFolder(folder, cwd)),
  );
}

/** Whether `folder`, resolved through symlinks from `cwd`, holds a `.git` folder */
function holdsGitFolder(folder: string, cwd: string): boolean {
  try {
    const dir = fs.realpathSync(path.resolve(fs.realpathSync(cwd), folder));
    return fs.statSync(path.join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

function argumentPointsOutsideWorkspace(arg: string): boolean {
  const path = argumentPath(arg);
  return path !== undefined && isOutsideWorkspacePath(path);
}

/** `.git/config` can hold a token (a CI checkout's http.extraheader) */
function argumentPointsIntoGit(arg: string): boolean {
  const path = argumentPath(arg);
  return path !== undefined && isGitInternalPath(path);
}

/**
 * Whether a file a command reads in `cwd` leads, through symlinks, out of
 * `cwd` or into its `.git` folder: a committed link `notes` → `.git/config`
 * or `~/.docker/config.json`, or a folder link on the way. A name-only
 * command may read in `.git`. A path that doesn't exist reads nothing.
 */
function leadsOutOfReach(
  file: string,
  cwd: string,
  nameOnly: boolean,
): boolean {
  let relative: string;
  try {
    const root = fs.realpathSync(cwd);
    relative = path.relative(root, fs.realpathSync(path.resolve(root, file)));
  } catch {
    return false;
  }
  return (
    path.isAbsolute(relative) ||
    relative.split(path.sep)[0] === ".." ||
    (!nameOnly && isGitInternalPath(relative))
  );
}

function argumentLeadsOutOfReach(
  arg: string,
  cwds: readonly string[],
  nameOnly: boolean,
): boolean {
  const file = argumentPath(arg);
  return !!file && cwds.some((cwd) => leadsOutOfReach(file, cwd, nameOnly));
}

/**
 * Whether `arg` is the long option `name` or an abbreviation of it at least
 * `min` characters long, as getopt_long and git's option parser accept
 * (`--out` for `--output`)
 */
function isLongOption(arg: string, name: string, min: number): boolean {
  const given = arg.split("=")[0];
  return given.length >= min && name.startsWith(given);
}

/** Git options before the subcommand that only turn the pager off */
const GIT_PAGER_OPTIONS = ["--no-pager", "-P"];

/**
 * The git subcommand and its arguments. Only `--no-pager` and `-P` may come
 * before it: any other option there (`-c`, `-C`, `--git-dir`, `--exec-path`)
 * changes which repository, configuration or programs git uses, so there is
 * no subcommand to approve.
 */
function gitSubcommand(args: string[]): {
  subcommand?: string;
  rest: string[];
} {
  let index = 0;
  while (index < args.length && GIT_PAGER_OPTIONS.includes(args[index])) {
    index++;
  }
  const subcommand = args[index];
  if (subcommand === undefined || subcommand.startsWith("-")) {
    return { rest: [] };
  }
  return { subcommand, rest: args.slice(index + 1) };
}

/** Git subcommands that only read the repository */
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "blame",
  "cat-file",
  "check-ignore",
  "count-objects",
  "describe",
  "diff",
  "diff-tree",
  "for-each-ref",
  "grep",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "name-rev",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-ref",
  "status",
]);

/** `git branch` options that only list branches */
const GIT_BRANCH_LISTING_OPTIONS = new Set([
  "--show-current",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
]);

/**
 * `isSafeCommand` approves some commands that run repository code, write
 * files, or print a file outside the workspace or inside `.git`. Strict mode
 * (unattended runs) asks for those. A workspace read such as `ls` or `cat
 * package.json` stays approved.
 */
function strictSafeCommandNeedsPermission(
  baseCommand: string,
  args: string[],
  cwds: readonly string[],
): boolean {
  if (readsNamesFromFile(baseCommand, args)) {
    return true;
  }
  // rg skips `.git` as a hidden folder, but --hidden, -u and -g '*' search
  // it, and so does plain `rg x` when an ignore file in the tree (`.ignore`,
  // `.rgignore`, a pull request's own) lists `!.git`
  if (baseCommand === "rg") {
    return true;
  }
  if (baseCommand === "grep" && grepReadsGitFolder(args, cwds)) {
    return true;
  }
  // A recursive diff reads every file of two folders, `.git` included, and
  // prints one that only one side has with -N (diff -rN . other)
  if (
    baseCommand === "diff" &&
    args.some(
      (arg) => /^-[^-]*r/.test(arg) || isLongOption(arg, "--recursive", 5),
    )
  ) {
    return true;
  }
  const reads = readArguments(baseCommand, args);
  const nameOnly = NAME_ONLY_COMMANDS.has(baseCommand);
  if (
    FILE_READ_COMMANDS.has(baseCommand) &&
    (reads.some(argumentPointsOutsideWorkspace) ||
      (!nameOnly && reads.some(argumentPointsIntoGit)) ||
      reads.some((arg) => argumentLeadsOutOfReach(arg, cwds, nameOnly)))
  ) {
    return true;
  }
  if (baseCommand === "git") {
    const { subcommand, rest } = gitSubcommand(args);
    if (subcommand === "branch") {
      return !rest.every((arg) => GIT_BRANCH_LISTING_OPTIONS.has(arg));
    }
    if (subcommand === "remote") {
      // Only the names: -v and get-url print URLs, and a CI job's token can
      // be in one (https://gitlab-ci-token:...@host, or through insteadOf)
      return rest.length > 0;
    }
    // A read-only subcommand writes no file (--output) and reads none
    // outside the workspace or inside .git (blame --contents). diff
    // --no-index compares two folders as a whole, `.git` included.
    return rest.some(
      (arg) =>
        arg === "--no-index" ||
        arg === "--output" ||
        arg.startsWith("--output=") ||
        argumentPointsOutsideWorkspace(arg) ||
        argumentPointsIntoGit(arg) ||
        argumentLeadsOutOfReach(arg, cwds, false),
    );
  }
  return (
    baseCommand === "npm" ||
    baseCommand === "yarn" ||
    baseCommand === "pnpm" ||
    baseCommand === "make" ||
    baseCommand === "gradle" ||
    baseCommand === "mvn" ||
    baseCommand === "cargo" ||
    baseCommand === "tar" ||
    baseCommand === "zip"
  );
}

/**
 * Whether a text tool only prints: READ_ONLY_TEXT_COMMANDS, and the forms of
 * `sort`, `uniq`, `printf`, `rg`, `tree` and `sed` that write no file and run
 * no other program
 */
function isReadOnlyTextCommand(baseCommand: string, args: string[]): boolean {
  if (READ_ONLY_TEXT_COMMANDS.includes(baseCommand)) {
    return true;
  }
  switch (baseCommand) {
    case "sort":
      // -o writes a file, -T temporary files, --compress-program runs one
      return !args.some(
        (arg) =>
          /^-[^-]*[oT]/.test(arg) ||
          isLongOption(arg, "--output", 3) ||
          isLongOption(arg, "--temporary-directory", 3) ||
          isLongOption(arg, "--compress-program", 4),
      );
    case "uniq":
      // A second file operand is the output file
      return (
        args.filter((arg) => arg === "-" || !arg.startsWith("-")).length <= 1
      );
    case "printf":
      // bash's `printf -v name` sets a variable
      return !args.some((arg) => arg.startsWith("-v"));
    case "rg":
      // --pre and --hostname-bin run a program
      return !args.some(
        (arg) => arg.startsWith("--pre") || arg.startsWith("--hostname-bin"),
      );
    case "tree":
      // -o writes a file, and -R writes a 00Tree.html in each folder (tree(1))
      return !args.some((arg) => /^-[^-]*[oR]/.test(arg));
    case "sed": {
      // Only `sed -n '<N>p'` and `sed -n '<N>,<M>p'`, which print lines.
      // Other scripts can write a file (w) or run a command (e).
      const options = args.filter((arg) => arg.startsWith("-"));
      const operands = args.filter((arg) => !arg.startsWith("-"));
      return (
        options.length === 1 &&
        options[0] === "-n" &&
        operands.length > 0 &&
        /^\d+(,\d+)?p$/.test(operands[0])
      );
    }
    default:
      return false;
  }
}

/**
 * Checks if a command is safe and can be auto-approved
 */
function isSafeCommand(baseCommand: string, args: string[]): boolean {
  // Information commands
  const infoCommands = [
    "ls",
    "dir",
    "pwd",
    "whoami",
    "id",
    "hostname",
    "uname",
    "date",
    "uptime",
    "df",
    "du",
    "free",
    "top",
    "htop",
    "ps",
    "jobs",
    "which",
    "whereis",
    "type",
    "file",
    "stat",
    "wc",
    "head",
    "tail",
  ];

  if (infoCommands.includes(baseCommand)) {
    return true;
  }

  // Read-only file operations
  const readCommands = ["cat", "less", "more", "nl", "od", "strings"];
  if (readCommands.includes(baseCommand)) {
    return true;
  }

  // Safe text processing
  if (baseCommand === "echo") {
    return true;
  }

  if (baseCommand === "grep" && !args.includes("--exec")) {
    return true;
  }

  if (isReadOnlyTextCommand(baseCommand, args)) {
    return true;
  }

  // Safe find (without dangerous flags). -fprint and the like write a file
  // whose content the line chooses (`-fprintf .git/hooks/pre-commit ...`).
  if (baseCommand === "find") {
    const dangerousFlags = [
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-delete",
      "-fprint",
      "-fprint0",
      "-fprintf",
      "-fls",
    ];
    if (!args.some((arg) => dangerousFlags.includes(arg))) {
      return true;
    }
  }

  // Git subcommands that read the repository. `branch` and `remote` can
  // also change it; strict mode allows only their listing forms.
  if (baseCommand === "git") {
    const { subcommand, rest } = gitSubcommand(args);
    // `git grep -O` opens the matches with a command of its choosing
    if (
      subcommand === "grep" &&
      rest.some(
        (arg) =>
          /^-[^-]*O/.test(arg) || isLongOption(arg, "--open-files-in-pager", 4),
      )
    ) {
      return false;
    }
    if (
      subcommand !== undefined &&
      (READ_ONLY_GIT_SUBCOMMANDS.has(subcommand) ||
        subcommand === "branch" ||
        subcommand === "remote")
    ) {
      return true;
    }
  }

  // Safe npm/yarn commands
  if (
    baseCommand === "npm" ||
    baseCommand === "yarn" ||
    baseCommand === "pnpm"
  ) {
    const safeOps = ["test", "build", "start", "run"];
    if (args.length > 0 && safeOps.includes(args[0])) {
      // Check for suspicious script names
      const suspiciousScripts = [
        "preinstall",
        "postinstall",
        "prepare",
        "prepublish",
      ];
      if (args.length > 1 && !suspiciousScripts.includes(args[1])) {
        return true;
      }
    }
  }

  // Safe build commands
  const buildCommands = ["make", "gradle", "mvn", "cargo"];
  if (buildCommands.includes(baseCommand)) {
    const safeBuildOps = ["build", "compile", "test", "check", "clean"];
    if (args.some((arg) => safeBuildOps.includes(arg))) {
      return true;
    }
  }

  // Safe compression (creation only, not extraction to system paths)
  if (baseCommand === "tar") {
    // Check for create flag
    if (
      args.some((arg) => arg.includes("c")) &&
      !args.some(
        (arg, idx) =>
          (arg === "-C" &&
            idx < args.length - 1 &&
            args[idx + 1].startsWith("/")) ||
          arg.startsWith("-C/"),
      )
    ) {
      return true;
    }
  }

  if (baseCommand === "zip" && !args.some((arg) => arg.startsWith("-d/"))) {
    return true;
  }

  return false;
}

/**
 * Checks for command substitution patterns
 */
function hasCommandSubstitution(command: string): boolean {
  // Backticks
  if (command.includes("`")) {
    return true;
  }

  // $() substitution
  if (command.includes("$(")) {
    return true;
  }

  // Process substitution <() or >()
  if (command.match(/<\(|>\(/)) {
    return true;
  }

  return false;
}

/**
 * Extracts commands from substitution patterns
 */
export function extractSubstitutedCommands(command: string): string[] {
  const commands: string[] = [];

  // Extract from backticks
  const backtickMatches = command.match(/`([^`]+)`/g);
  if (backtickMatches) {
    commands.push(...backtickMatches.map((m) => m.slice(1, -1)));
  }

  // Extract from $() - handle nested parentheses
  let idx = 0;
  while (idx < command.length) {
    const dollarParen = command.indexOf("$(", idx);
    if (dollarParen === -1) break;

    // Find matching closing parenthesis
    let depth = 1;
    let endIdx = dollarParen + 2;
    while (endIdx < command.length && depth > 0) {
      if (command[endIdx] === "(") depth++;
      else if (command[endIdx] === ")") depth--;
      endIdx++;
    }

    if (depth === 0) {
      // Extract the command inside $()
      const extracted = command.slice(dollarParen + 2, endIdx - 1);
      commands.push(extracted);
      // Also check for nested substitutions within this command
      if (extracted.includes("$(") || extracted.includes("`")) {
        commands.push(...extractSubstitutedCommands(extracted));
      }
    }

    idx = endIdx;
  }

  return commands;
}

/**
 * Checks if the original command contains a function definition
 */
function isFunctionDefinition(
  tokens: string[],
  originalCommand: string,
): boolean {
  // Check for 'function' keyword as first token
  if (tokens.length > 0 && tokens[0] === "function") {
    return true;
  }

  // Check original command for function definition patterns
  // Patterns: word() {, function word {, function word() {
  const functionPatterns = [
    /^\s*\w+\s*\(\)\s*\{/, // name() {
    /^\s*function\s+\w+\s*\{/, // function name {
    /^\s*function\s+\w+\s*\(\)/, // function name()
  ];

  if (functionPatterns.some((pattern) => pattern.test(originalCommand))) {
    return true;
  }

  return false;
}

/**
 * Checks for obfuscation patterns
 */
function hasObfuscationPatterns(command: string): boolean {
  // $'...' and $"..." quoting, which the parser doesn't read
  if (hasDollarQuote(command)) {
    return true;
  }

  // Base64 encoding
  if (command.match(/base64\s+-d|base64\s+--decode/)) {
    return true;
  }

  // Hex encoding
  if (command.match(/\\x[0-9a-f]{2}/i)) {
    return true;
  }

  // Unicode escapes
  if (command.match(/\\u[0-9a-f]{4}/i)) {
    return true;
  }

  // Octal escapes
  if (command.match(/\\[0-7]{3}/)) {
    return true;
  }

  // echo -e with escapes
  if (
    command.includes("echo") &&
    command.includes("-e") &&
    command.match(/\\[xnu0-7]/)
  ) {
    return true;
  }

  // Suspicious use of printf
  if (command.includes("printf") && command.match(/\\[xnu0-7]/)) {
    return true;
  }

  // xxd for hex decoding
  if (command.includes("xxd") && command.includes("-r")) {
    return true;
  }

  // od for octal/hex decoding
  if (
    command.includes("od") &&
    (command.includes("-x") || command.includes("-o"))
  ) {
    return true;
  }

  return false;
}
