import fs from "node:fs";
import path from "node:path";

import { quote } from "shell-quote";

import { normalizeCommandName } from "./destructiveCommands.js";
import {
  braceExpansions,
  evaluateLineStructure,
  evaluateTerminalCommandSecurity,
  globRegExp,
  isGitInternalPath,
} from "./evaluateTerminalCommandSecurity.js";
import { isValidCommandRule } from "./commandRule.js";
import { runsAnotherCommand, splitCommand } from "./splitCommand.js";
import { ToolPolicy } from "./types.js";

/** `*` matches any characters (newlines too), `?` one character */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
    "s",
  );
}

/**
 * Whether an allow rule, the inside of `Bash(...)`, covers one command: the
 * command's words joined by spaces match the glob, as written
 */
export function commandMatchesAllowRule(
  words: readonly string[],
  rule: string,
): boolean {
  return words.length > 0 && globToRegExp(rule).test(words.join(" "));
}

/**
 * Whether an exclude or ask written as `Bash(glob)` covers one command. It
 * errs toward matching: the command name is compared without its directory
 * (`/usr/bin/npm`), and the glob's other words need only appear in order, so
 * `npm install*` covers `npm -g install x` and `npm --prefix /tmp install x`.
 * An argument with an unexpanded `$` could be anything, so it matches any
 * word. A rule that names a concrete command (`npm install*`) doesn't match
 * a command named by a variable (`$CMD`); `Bash(*)` and a rule that spells
 * the variable out (`Bash($CMD*)`) do.
 */
export function commandMatchesDenyRule(
  words: readonly string[],
  glob: string,
): boolean {
  if (words.length === 0) {
    return false;
  }
  const argv = [normalizeCommandName(words[0]), ...words.slice(1)];
  if (globToRegExp(glob).test(argv.join(" "))) {
    return true;
  }
  const [name, ...rest] = glob.trim().split(/\s+/);
  if (!globToRegExp(normalizeCommandName(name)).test(argv[0])) {
    return false;
  }
  const argumentMatches = (word: string, part: string) =>
    word.includes("$") || globToRegExp(part).test(word);
  let next = 1;
  for (const part of rest) {
    while (next < argv.length && !argumentMatches(argv[next], part)) {
      next++;
    }
    if (next === argv.length) {
      return false;
    }
    next++;
  }
  return true;
}

/**
 * The allow rule that remembers one command, or undefined when it can't be
 * written as one. The command and its subcommand are kept (`npm test` →
 * `npm test*`), or the whole command when the first argument is an option
 * (`ls -la` → `ls -la`), so `npm test` never approves `npm install`.
 */
export function ruleForCommand(words: readonly string[]): string | undefined {
  if (words.length === 0) {
    return undefined;
  }
  const prefix = words.length > 1 && !words[1].startsWith("-");
  const kept = prefix ? words.slice(0, 2) : words;
  // A word with a glob character, a parenthesis or a space can't be written
  // back as the same rule
  if (kept.some((word) => word === "" || /[*?()\s]/.test(word))) {
    return undefined;
  }
  const rule = kept.join(" ");
  return prefix ? `${rule}*` : rule;
}

/** One command of a plain chain */
export interface ChainCommand {
  /** The command's words, as splitCommand reads them */
  words: string[];
  /** The command as a line the evaluator reads the same way */
  text: string;
  /** The files the command reads with `<` (SplitCommand.reads) */
  reads: string[];
  /**
   * The directory the command runs in, when the line's is known: the folder
   * a leading `cd` enters, for the commands after it
   */
  cwd?: string;
  /**
   * The line starts with this command, a `cd`, `pushd` or `Set-Location`
   * into a subdirectory of ChainOptions.cwd (see subdirectoryEntered)
   */
  entersSubdirectory?: true;
}

/**
 * Commands that change the shell for the commands after them, in lower case.
 * Windows runs commands in PowerShell (secureShellCommand), which ignores
 * case and has its own names for the same.
 */
const SHELL_STATE_COMMANDS = new Set([
  "export",
  "declare",
  "typeset",
  "local",
  "readonly",
  "set",
  "unset",
  "alias",
  "unalias",
  "source",
  ".",
  "exec",
  "trap",
  "umask",
  "ulimit",
  "shopt",
  "hash",
  "enable",
  "popd",
  "read",
  "mapfile",
  "readarray",
  "pop-location",
  "set-alias",
  "sal",
  "new-alias",
  "nal",
  "set-variable",
  "sv",
  "new-variable",
  "nv",
  "set-item",
  "si",
  "import-module",
  "ipmo",
]);

/** `cd`, `pushd`, zsh's `chdir` and PowerShell's names for them */
const DIRECTORY_COMMANDS = new Set([
  "cd",
  "pushd",
  "chdir",
  "set-location",
  "sl",
  "push-location",
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * The folder `cd dir` or `pushd dir` enters, when it names an existing path
 * inside `cwd` and outside `.git` (a file makes `cd` fail, which leaves the
 * shell in `cwd`), read the way the shell will: symlinks followed, and a
 * relative name taken from `cwd` (the shell starts there without CDPATH,
 * see secureShellCommand). Only a name of letters, digits, `_`, `.`, `-`, spaces
 * and `/` that starts with none of `-`, a space or `//` qualifies: bash or
 * PowerShell reads anything else as more than a name (`~`, `$`, a glob, a
 * brace, the stack entries `-` and `+1`, PowerShell's `@HOME` splat and
 * typographic quotes), and `//host/share` is a network share on Windows,
 * which resolving it here would connect to. The folder must also be a
 * plain subdirectory (see plainSubdirectory).
 */
function subdirectoryEntered(
  args: readonly string[],
  cwd: string,
): string | undefined {
  const operands = args.filter((word) => word === "-" || !word.startsWith("-"));
  const dir = operands[0];
  if (
    operands.length !== 1 ||
    !/^(?!\/\/)[\p{L}\p{N}_./][\p{L}\p{N}_. /-]*$/u.test(dir)
  ) {
    return undefined;
  }
  return plainSubdirectory(dir, cwd);
}

/**
 * The folder the path `dir` leads to, symlinks followed and a relative path
 * taken from `cwd`, when that is `cwd` or a folder inside it and outside
 * `.git`. A path with a `..` segment doesn't qualify (`cd` reads it before
 * symlinks, and `cd -P` after), nor one that starts with two slashes, a
 * network share on Windows that resolving it would connect to. Nor does a
 * folder in or under one that looks like a git directory (see
 * looksLikeGitDirectory).
 */
export function plainSubdirectory(
  dir: string,
  cwd: string,
): string | undefined {
  if (/^[\\/]{2}/.test(dir) || dir.split(/[\\/]/).includes("..")) {
    return undefined;
  }
  try {
    const root = fs.realpathSync(cwd);
    const target = fs.realpathSync(path.resolve(root, dir));
    const relative = path.relative(root, target);
    if (
      path.isAbsolute(relative) ||
      relative.split(path.sep)[0] === ".." ||
      isGitInternalPath(relative)
    ) {
      return undefined;
    }
    // Git looks for a repository from the new folder up, so every folder
    // between it and cwd counts. The walk can miss `root` on Windows, where
    // path.relative ignores case and `!==` doesn't (a junction to
    // `c:\WORK\sub` under `C:\work`): stop at the drive root instead of
    // looping there.
    for (let dir = target; dir !== root; dir = path.dirname(dir)) {
      if (looksLikeGitDirectory(dir) || path.dirname(dir) === dir) {
        return undefined;
      }
    }
    return target;
  } catch {
    return undefined;
  }
}

/**
 * Whether git would take a folder for a repository of its own: a bare one
 * has `HEAD` and `objects` at its top, or `HEAD` and a `commondir` file
 * naming the folder that has them. A commit can add such a folder (a
 * `.git` folder it can't), and git run inside it reads its `config`, which
 * can name a program to run (`core.fsmonitor`, `diff.external`,
 * `gpg.program`). Git also wants `refs`; this asks without it.
 */
function looksLikeGitDirectory(dir: string): boolean {
  // A `commondir` file takes objects, refs and config from another folder
  // (gitrepository-layout(5)), so HEAD and commondir are enough
  return (
    fs.existsSync(path.join(dir, "HEAD")) &&
    (fs.existsSync(path.join(dir, "objects")) ||
      fs.existsSync(path.join(dir, "commondir")))
  );
}

/**
 * Whether the line starts with `words` as written, separated only by spaces
 * or tabs: no `\`, quote or other escape in that command, which bash and
 * PowerShell could read differently
 */
function startsWithWords(line: string, words: readonly string[]): boolean {
  const escaped = words.map((word) =>
    word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return new RegExp(`^\\s*${escaped.join("[ \\t]+")}(?=[\\s;&|]|$)`).test(line);
}

/** The folder `words` enters when it is a `cd`, `pushd` or `Set-Location` into a subdirectory of `cwd` */
function subdirectoryCdEnters(
  words: readonly string[],
  cwd: string | undefined,
): string | undefined {
  return cwd &&
    DIRECTORY_COMMANDS.has(normalizeCommandName(words[0]).toLowerCase())
    ? subdirectoryEntered(words.slice(1), cwd)
    : undefined;
}

/**
 * Whether a command changes what the commands after it do: an assignment on
 * its own, `export`, `source`, `alias`, `Set-Alias`..., or a `cd`, `pushd` or
 * `Set-Location` other than the one into a subdirectory that starts the line
 * (`cd .. && git push` pushes another repository). Later in the line, an
 * earlier command could have made the directory a symlink.
 */
function changesShellState(
  words: readonly string[],
  leadingCdIntoSubdirectory: boolean,
): boolean {
  if (words.every((word) => ASSIGNMENT.test(word))) {
    return true;
  }
  const name = normalizeCommandName(words[0]).toLowerCase();
  if (SHELL_STATE_COMMANDS.has(name)) {
    return true;
  }
  if (DIRECTORY_COMMANDS.has(name)) {
    return !leadingCdIntoSubdirectory;
  }
  return false;
}

/**
 * The command as a line: quoted so it parses back to the same words, except
 * that a word with `$` is double-quoted, so the evaluator still sees it
 * expand
 */
function commandText(words: readonly string[]): string {
  return words
    .map((word) =>
      word.includes("$")
        ? `"${word.replace(/["\\`]/g, "\\$&")}"`
        : quote([word]),
    )
    .join(" ");
}

/**
 * The commands of a plain chain, or undefined when the line isn't one. A
 * plain chain joins simple commands with `&&`, `||`, `;`, `|` and line
 * breaks, with redirects, and nothing else (see SplitCommand.nested). Every
 * command splitCommand lists is included, so a wrapper (`timeout 60 npm
 * test`) is there both as written and as the command it runs. A command that
 * changes the shell for later commands (`export`, `source`, `cd ..`) makes a
 * line of several commands ineligible; see changesShellState for `cd`.
 */
export function chainCommands(
  line: string,
  options?: ChainOptions,
): ChainCommand[] | undefined {
  const split = splitCommand(line);
  if (split.opaque || split.nested || split.commands.length === 0) {
    return undefined;
  }
  // splitCommand reads `\` as bash does, an escape, and PowerShell keeps it
  // as a folder separator (`cd a\..\..\b`), so a `cd` written with one can't
  // be read. One elsewhere in the line (`grep '\.ts$'`) doesn't matter.
  const cwd =
    !line.includes("\\") || startsWithWords(line, split.commands[0])
      ? options?.cwd
      : undefined;
  // Without cwd, every cd counts as changing the shell. The commands after a
  // leading cd run in the folder it enters.
  const entered = subdirectoryCdEnters(split.commands[0], cwd);
  if (
    !split.single &&
    split.commands.some((words, index) =>
      changesShellState(words, index === 0 && entered !== undefined),
    )
  ) {
    return undefined;
  }
  return split.commands.map((words, index) => ({
    words,
    text: commandText(words),
    reads: split.reads[index],
    cwd: index > 0 && entered ? entered : options?.cwd,
    ...(index === 0 && entered ? { entersSubdirectory: true as const } : {}),
  }));
}

export interface ChainOptions {
  /**
   * The directory the line runs in. With it, a line may start with a `cd`,
   * `pushd` or `Set-Location` into one of its subdirectories
   * (`cd sub && npm test`).
   */
  cwd?: string;
  /**
   * Files that read-only commands may not name without asking, such as
   * `.env` (see isReadOnlyChainCommand). Called with each path a command's
   * words and `<` files can name (see namesProtectedPath), relative to the
   * folder the command runs in or as written.
   */
  isProtectedPath?: (path: string) => boolean;
}

/**
 * Whether one command of a plain chain only reads: the evaluator approves it
 * in strict mode, the mode unattended runs use (`ls`, `cat src/a.ts`, `git
 * status`, `grep`; nothing that writes a file, runs repository code or reads
 * outside the workspace or inside `.git`, also through a symlink from the
 * command's directory), or it is the `cd` into a subdirectory that starts
 * the line. A command whose words or `<` files can name a protected file
 * (`cat .env`, `cat < .env`, `cat .e*`) isn't, though a broader read (`grep
 * -r x src`) can still reach one.
 */
export function isReadOnlyChainCommand(
  command: ChainCommand,
  options?: Pick<ChainOptions, "isProtectedPath">,
): boolean {
  const isProtectedPath = options?.isProtectedPath;
  if (
    isProtectedPath &&
    (command.words
      .slice(1)
      .some((word) =>
        namesProtectedPath(word, true, command.cwd, isProtectedPath),
      ) ||
      command.reads.some((file) =>
        namesProtectedPath(file, false, command.cwd, isProtectedPath),
      ))
  ) {
    return false;
  }
  return (
    command.entersSubdirectory === true ||
    evaluateTerminalCommandSecurity("allowedWithoutPermission", command.text, {
      strict: true,
      cwd: command.cwd,
    }) === "allowedWithoutPermission"
  );
}

/**
 * Whether a word of a command, or a file it reads with `<` (`option` false),
 * can name a path `isProtected` accepts once the shell and the command read
 * it: each brace expansion (`.{env,txt}`), the path after a `:` (git's
 * `HEAD:config.json`), for an option the value of `--opt=value` or one glued
 * to a short option (`-f.env`), each file a glob matches in `cwd` (`.e*`),
 * and the file a symlink leads to (`notes` → `.env`, `cd alias` →
 * `secrets`). A word past 256 expansions counts, and so does a glob when
 * `cwd` isn't known.
 */
function namesProtectedPath(
  word: string,
  option: boolean,
  cwd: string | undefined,
  isProtected: (path: string) => boolean,
): boolean {
  const words = braceExpansions(word, 256);
  if (words === undefined) {
    return true;
  }
  return words.some((expanded) => {
    let paths = [expanded];
    if (option && expanded.startsWith("--")) {
      const eq = expanded.indexOf("=");
      paths = eq === -1 ? [] : [expanded.slice(eq + 1)];
    } else if (option && expanded.startsWith("-")) {
      // The value can start after any option letter: `-nf.env`
      paths = Array.from({ length: expanded.length - 2 }, (_, index) =>
        expanded.slice(index + 2),
      );
    }
    return paths
      .flatMap((file) => {
        const parts = file.split(":");
        return parts.map((_, index) => parts.slice(index).join(":"));
      })
      .some(
        (file) =>
          file !== "" &&
          (isProtected(file) || reachesProtectedFile(file, cwd, isProtected)),
      );
  });
}

/**
 * Whether `file`, as the shell reads it in `cwd`, matches a file `isProtected`
 * accepts or leads to one through symlinks. A glob is matched as bash does
 * without dotglob: a `*`, `?` or `[...]` doesn't match a leading `.`. One
 * with `**`, which zsh and bash's globstar read as any depth, or past 1000
 * files counts.
 */
function reachesProtectedFile(
  file: string,
  cwd: string | undefined,
  isProtected: (path: string) => boolean,
): boolean {
  const isGlob = /[*?[]/.test(file);
  if (cwd === undefined) {
    return isGlob;
  }
  const child = (folder: string, name: string) =>
    folder === "" ? name : `${folder.replace(/\/$/, "")}/${name}`;
  let matches = [file];
  if (isGlob) {
    matches = [file.startsWith("/") ? "/" : ""];
    for (const part of file.split("/").filter((part) => part !== "")) {
      if (!/[*?[]/.test(part)) {
        matches = matches.map((folder) => child(folder, part));
        continue;
      }
      const pattern = part.includes("**") ? undefined : globRegExp(part);
      if (pattern === undefined) {
        return true;
      }
      matches = matches.flatMap((folder) => {
        try {
          return fs
            .readdirSync(path.resolve(cwd, folder || "."))
            .filter(
              (name) =>
                (part.startsWith(".") || !name.startsWith(".")) &&
                pattern.test(name),
            )
            .map((name) => child(folder, name));
        } catch {
          return [];
        }
      });
      if (matches.length > 1000) {
        return true;
      }
    }
  }
  return matches.some((match) => {
    if (isGlob && isProtected(match)) {
      return true;
    }
    try {
      const root = fs.realpathSync(cwd);
      const relative = path.relative(
        root,
        fs.realpathSync(path.resolve(root, match)),
      );
      return (
        relative !== "" &&
        !path.isAbsolute(relative) &&
        relative.split(path.sep)[0] !== ".." &&
        isProtected(relative.split(path.sep).join("/"))
      );
    } catch {
      return false;
    }
  });
}

/**
 * Whether a line runs without asking because each of its commands would on
 * its own: it is a plain chain (chainCommands), what joins the commands is
 * safe (no catastrophic or destructive command, no redirect that writes a
 * file, no pipe into an interpreter or a network tool, no substitution or
 * obfuscation; see evaluateLineStructure), and `isAllowed` allows every
 * command. A single command is a chain of one.
 */
export function allowsCommandChain(
  line: string,
  isAllowed: (command: ChainCommand) => boolean,
  options?: ChainOptions,
): boolean {
  const commands = chainCommands(line, options);
  // A file read with `<` is relative to the folder its command runs in
  const cwds = [
    ...new Set(
      commands?.flatMap((command) => (command.cwd ? [command.cwd] : [])),
    ),
  ];
  return (
    !!commands &&
    evaluateLineStructure(line, cwds) === "allowedWithoutPermission" &&
    commands.every(isAllowed)
  );
}

/**
 * The allow rules that let this line run without asking next time, one per
 * command `isAllowed` doesn't allow yet, or undefined when nothing may be
 * remembered: the line isn't a plain chain or fails the structure check
 * (see allowsCommandChain), a command is a wrapper or has a `NAME=value`
 * prefix, or a command can't be written as a rule (see ruleForCommand).
 */
export function rulesToRemember(
  line: string,
  isAllowed: (command: ChainCommand) => boolean,
  options?: ChainOptions,
): string[] | undefined {
  const commands = chainCommands(line, options);
  if (
    !commands ||
    commands.some((command) => runsAnotherCommand(command.words))
  ) {
    return undefined;
  }
  const rules: string[] = [];
  for (const command of commands) {
    if (isAllowed(command)) {
      continue;
    }
    const rule = ruleForCommand(command.words);
    if (!rule) {
      return undefined;
    }
    if (!rules.includes(rule)) {
      rules.push(rule);
    }
  }
  const covered = allowsCommandChain(
    line,
    (command) =>
      isAllowed(command) ||
      rules.some((rule) => commandMatchesAllowRule(command.words, rule)),
    options,
  );
  return rules.length > 0 && covered ? rules : undefined;
}

/**
 * The extension's check for a line that runs without asking: each command of
 * the line matches a trusted rule, only reads (isReadOnlyChainCommand), or,
 * under Automatic, is approved by the evaluator on its own, and the line
 * passes allowsCommandChain. A tool the user excluded stays excluded.
 */
export function isTrustedTerminalCommand(
  line: string,
  trustedRules: readonly string[],
  basePolicy: ToolPolicy,
  options?: ChainOptions,
): boolean {
  return (
    basePolicy !== "disabled" &&
    allowsCommandChain(
      line,
      (command) =>
        isCoveredWithoutAsking(command, trustedRules, basePolicy, options),
      options,
    )
  );
}

/**
 * The extension's policy for a terminal line: the evaluator's, except that a
 * line it would run without asking asks when the line fails the check
 * isTrustedTerminalCommand holds a chain to (evaluateLineStructure). That
 * check catches a redirect or a pipe into `tee` that writes a file:
 * `git status > notes.txt` follows a symlink the line can't show.
 */
export function evaluateTerminalLinePolicy(
  basePolicy: ToolPolicy,
  line: string | null | undefined,
): ToolPolicy {
  const policy = evaluateTerminalCommandSecurity(basePolicy, line);
  return policy === "allowedWithoutPermission" &&
    typeof line === "string" &&
    evaluateLineStructure(line) !== "allowedWithoutPermission"
    ? "allowedWithPermission"
    : policy;
}

/**
 * The rules to add to the trusted list so this line runs without asking next
 * time, or undefined (see rulesToRemember)
 */
export function trustedCommandRulesToRemember(
  line: string,
  trustedRules: readonly string[],
  basePolicy: ToolPolicy,
  options?: ChainOptions,
): string[] | undefined {
  if (basePolicy === "disabled") {
    return undefined;
  }
  return rulesToRemember(
    line,
    (command) =>
      isCoveredWithoutAsking(command, trustedRules, basePolicy, options),
    options,
  );
}

/**
 * A trusted rule, or a read-only command under either policy. Automatic
 * also covers what the evaluator approves for it: build, test and file
 * commands such as `cp` and `pytest`, and reads of protected files.
 */
function isCoveredWithoutAsking(
  command: ChainCommand,
  trustedRules: readonly string[],
  basePolicy: ToolPolicy,
  options: ChainOptions | undefined,
): boolean {
  return (
    trustedRules.some(
      (rule) =>
        isValidCommandRule(rule) &&
        commandMatchesAllowRule(command.words, rule),
    ) ||
    isReadOnlyChainCommand(command, options) ||
    evaluateTerminalCommandSecurity(basePolicy, command.text) ===
      "allowedWithoutPermission"
  );
}
