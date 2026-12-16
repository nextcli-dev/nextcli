import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { BuiltInToolNames } from "../builtIn";
import { terminalCommandTrust } from "./terminalAccess";

const RUN = BuiltInToolNames.RunTerminalCommand;

// The folder the command runs in, with subfolders to cd into
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-access-"));
fs.mkdirSync(path.join(CWD, "core"));
fs.mkdirSync(path.join(CWD, "secrets"));
// A committed link into .git, from the top and from a subfolder
fs.mkdirSync(path.join(CWD, ".git"));
fs.writeFileSync(path.join(CWD, ".git", "config"), "[http]\n");
fs.writeFileSync(path.join(CWD, "core", "a.ts"), "x\n");
const DIR_LINK = process.platform === "win32" ? "junction" : "dir";
fs.symlinkSync(path.join(CWD, ".git"), path.join(CWD, "notes"), DIR_LINK);
fs.symlinkSync(
  path.join(CWD, ".git"),
  path.join(CWD, "core", "notes"),
  DIR_LINK,
);
// Protected files, a link to the secrets folder and, where the platform
// makes file links without admin rights, one to .env
for (const file of [
  ".env",
  "config.json",
  "auth.json",
  "id_rsa",
  "secrets/a.ts",
  "secrets/token.txt",
]) {
  fs.writeFileSync(path.join(CWD, file), "SECRET=x\n");
}
fs.symlinkSync(path.join(CWD, "secrets"), path.join(CWD, "alias"), DIR_LINK);
const FILE_LINKS = process.platform !== "win32";
if (FILE_LINKS) {
  fs.symlinkSync(".env", path.join(CWD, "envnote"));
}
afterAll(() => fs.rmSync(CWD, { recursive: true, force: true }));

describe("terminalCommandTrust", () => {
  it("trusts a chain of trusted commands under Ask First", () => {
    expect(
      terminalCommandTrust(
        RUN,
        { command: "git add -A && git commit -m x" },
        ["git add*", "git commit*"],
        "allowedWithPermission",
      ),
    ).toEqual({ trusted: true, rememberRules: undefined });
  });

  it("offers the rules for commands that aren't trusted yet", () => {
    expect(
      terminalCommandTrust(
        RUN,
        { command: "git add -A && git commit -m x" },
        ["git add*"],
        "allowedWithPermission",
      ),
    ).toEqual({ trusted: false, rememberRules: ["git commit*"] });
  });

  it("counts commands the evaluator approves under Automatic", () => {
    expect(
      terminalCommandTrust(
        RUN,
        { command: "cd core && npx vitest run" },
        ["npx vitest*"],
        "allowedWithoutPermission",
        CWD,
      ).trusted,
    ).toBe(true);
  });

  it("asks for a cd before another command when the folder isn't known", () => {
    // A remote window runs commands in VS Code's terminal (localTerminalDirectory)
    expect(
      terminalCommandTrust(
        RUN,
        { command: "cd core && npx vitest run" },
        ["cd*", "npx vitest*"],
        "allowedWithPermission",
      ),
    ).toEqual({ trusted: false, rememberRules: undefined });
  });

  it("never trusts what the evaluator refuses or the user excluded", () => {
    expect(
      terminalCommandTrust(
        RUN,
        { command: "ls a#; rm -rf ~" },
        ["ls*", "rm*"],
        "allowedWithoutPermission",
      ),
    ).toEqual({ trusted: false, rememberRules: undefined });
    expect(
      terminalCommandTrust(
        RUN,
        { command: "git push" },
        ["git push*"],
        "disabled",
      ),
    ).toEqual({ trusted: false, rememberRules: undefined });
  });

  it("is empty for other tools and calls without a command", () => {
    expect(
      terminalCommandTrust(
        BuiltInToolNames.ReadFile,
        { command: "git push" },
        ["git push*"],
        "allowedWithPermission",
      ),
    ).toEqual({});
    expect(
      terminalCommandTrust(RUN, {}, ["git push*"], "allowedWithPermission"),
    ).toEqual({});
  });

  describe("read-only commands under Ask First", () => {
    const trust = (command: string, rules: string[] = []) =>
      terminalCommandTrust(
        RUN,
        { command },
        rules,
        "allowedWithPermission",
        CWD,
      );

    it.each([
      "cd core && git status --porcelain | head; git rev-parse --abbrev-ref HEAD; git log --oneline -3 main",
      "cd core && git grep -l -E 'from \"core(/|\")' origin/main -- src | grep -v -E '\\.test\\.|__tests__' | wc -l",
      "cat src/a.ts | sort | uniq -c",
      "ls -la",
    ])("runs %j with nothing trusted", (command) => {
      expect(trust(command)).toEqual({
        trusted: true,
        rememberRules: undefined,
      });
    });

    it("offers rules only for the commands that aren't read-only", () => {
      expect(trust("cd core && git status && npx vitest run")).toEqual({
        trusted: false,
        rememberRules: ["npx vitest*"],
      });
    });

    it.each([
      "cat .env",
      "cat ./.env.local",
      "grep -n KEY config/.env.production",
      `cat ${path.join(CWD, ".env")}`,
      "head -5 id_rsa",
      "ls secrets",
      "cd secrets && ls",
      "cat src/secrets/a.ts",
    ])("asks for %j, which names a file the read tools refuse", (command) => {
      expect(trust(command).trusted).toBe(false);
    });

    it.each([
      "cat < .env",
      "cat<.env",
      "< .env cat",
      "head -5 < .env",
      "grep '^' < .env",
      "cat < id_rsa",
      "cat < config.json",
      "cat < src/.env",
      "cat .{env,txt}",
      "cat .e*",
      "cat foo/{.env,a}",
      "cd alias && cat a.ts",
      "cd alias && grep -r . .",
      "git show HEAD:config.json",
      "git show :config.json",
      "git show HEAD:id_rsa",
      "git show HEAD:auth.json",
      "git show HEAD:secrets/token.txt",
      "git cat-file -p HEAD:secrets/a.ts",
      "grep -f.env src",
      "git grep -f.env -- src",
    ])(
      "asks for %j, a protected file in a form the shell or git rewrites",
      (command) => {
        expect(trust(command).trusted).toBe(false);
      },
    );

    it.runIf(FILE_LINKS)("asks for a read a link takes to .env", () => {
      for (const command of [
        "cat envnote",
        "head -5 < envnote",
        "strings envnote",
        "od envnote",
      ]) {
        expect(trust(command).trusted).toBe(false);
      }
    });

    it("asks for a read a link takes into .git", () => {
      for (const command of [
        "cat notes/config",
        "head -5 < notes/config",
        "cd core && cat notes/config",
      ]) {
        expect(trust(command).trusted).toBe(false);
      }
      expect(trust("cd core && cat a.ts").trusted).toBe(true);
    });

    it("still asks for commands that write, run code or leave the workspace", () => {
      for (const command of [
        "cp a b",
        "npm test",
        "git commit -m x",
        "cat ../other/a.ts",
        "cat .git/config",
        "git status > out.txt",
      ]) {
        expect(trust(command).trusted).toBe(false);
      }
    });

    it("runs a protected read the user trusts", () => {
      expect(trust("cat .env", ["cat .env"]).trusted).toBe(true);
    });
  });
});
