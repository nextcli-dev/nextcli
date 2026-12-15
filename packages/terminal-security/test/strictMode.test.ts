import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { evaluateTerminalCommandSecurity } from "../src/index.js";

// strict mode: with a base policy of "allow", only commands the evaluator
// approves on its own run without permission. Commands that normally follow
// the base policy (file and build commands) need permission instead.
describe("evaluateTerminalCommandSecurity strict mode", () => {
  const allow = "allowedWithoutPermission";
  const ask = "allowedWithPermission";

  it.each([
    "ls -la",
    "cat package.json",
    "git status",
    "git diff HEAD~1",
    "git log --oneline",
  ])("still allows the read-only command %s", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(allow);
  });

  it.each([
    "cp a.txt b.txt",
    "mv a.txt b.txt",
    "tee out.txt",
    "touch x",
    "mkdir out",
    "prettier --write .",
    "tsc --noEmit",
  ])("asks for %s, which follows the base policy otherwise", (command) => {
    expect(evaluateTerminalCommandSecurity(allow, command)).toBe(allow);
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each([
    "cat ~/.ssh/id_rsa",
    "head ~/.aws/credentials",
    "grep secret ~/.ssh/id_rsa",
    "ls /etc",
  ])("asks before reading %s, which is outside the workspace", (command) => {
    expect(evaluateTerminalCommandSecurity(allow, command)).toBe(allow);
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it("asks when a chained command follows the base policy", () => {
    expect(
      evaluateTerminalCommandSecurity(allow, "ls && cp a b", { strict: true }),
    ).toBe(ask);
  });

  it("keeps catastrophic commands disabled", () => {
    expect(
      evaluateTerminalCommandSecurity(allow, "rm -rf /", { strict: true }),
    ).toBe("disabled");
  });

  it("does not leak into the next, non-strict call", () => {
    evaluateTerminalCommandSecurity(allow, "cp a b", { strict: true });
    expect(evaluateTerminalCommandSecurity(allow, "cp a b")).toBe(allow);
  });
  it.each([
    "echo hi > notes.txt",
    "git log > out.txt",
    "cat a.txt >> b.txt",
    "git diff > patch.diff",
  ])("asks for %s, which writes a file", (command) => {
    expect(evaluateTerminalCommandSecurity(allow, command)).toBe(allow);
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each([
    "npm run build",
    "yarn run build",
    "pnpm run test",
    "make build",
    "cargo build",
    "gradle test",
    "mvn test",
    "tar -cf out.tar .",
    "zip out.zip a.txt",
    "git branch -D feature",
    "git remote add origin https://example.com",
    "git log --output=out.txt",
    "git diff --output=patch.diff",
  ])("asks for %s, which runs code or writes a file", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each(["ls 2>/dev/null", "git status 2>&1", "cat a.txt < b.txt"])(
    "still allows %s, which writes no file",
    (command) => {
      expect(
        evaluateTerminalCommandSecurity(allow, command, { strict: true }),
      ).toBe(allow);
    },
  );

  it.each([
    // Git subcommands that only read the repository
    "git rev-parse --abbrev-ref HEAD",
    "git rev-parse HEAD",
    "git grep -l -E 'from \"core(/|\")' origin/main -- extensions/cli/src",
    "git ls-tree -r origin/main --name-only extensions/cli/src",
    "git ls-files --others --exclude-standard",
    "git blame -L 10,20 src/a.ts",
    "git describe --tags",
    "git rev-list --count HEAD",
    "git merge-base HEAD origin/main",
    "git show-ref --heads",
    "git for-each-ref --format='%(refname)' refs/heads",
    "git cat-file -p HEAD",
    "git shortlog -sn HEAD",
    "git log --oneline origin/main..HEAD",
    "git diff main...HEAD -- src/",
    "git show HEAD:README.md",
    // Paging off, and the listing forms of branch and remote
    "git --no-pager log -3",
    "git -P diff HEAD~1",
    "git branch --show-current",
    "git branch -a",
    "git branch",
    "git remote",
    // Text tools that only print
    "sort -u names.txt",
    "uniq -c",
    "cut -d: -f1 a.txt",
    "tr a-z A-Z",
    "diff a.txt b.txt",
    "jq .scripts package.json",
    "tree -L 2",
    "sed -n 10,20p src/a.ts",
    "sed -n 5p src/a.ts",
    "printf '%s' x",
    "basename src/a.ts",
    "sha256sum package-lock.json",
    "test -f package.json",
    "wc -l src/a.ts",
  ])("allows the read-only command %s in both modes", (command) => {
    expect(evaluateTerminalCommandSecurity(allow, command)).toBe(allow);
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(allow);
  });

  it.each([
    // Options before the subcommand change the repository or configuration
    "git -c core.pager=./x log",
    "git -C ../other status",
    "git --git-dir=x log",
    // git grep -O runs a command of its choosing, abbreviated too
    "git grep -O foo",
    "git grep -nOvim foo",
    "git grep --open-files-in-pager=vim foo",
    "git grep --open foo",
    // Write a file, or run a program
    "sort -o out.txt a.txt",
    "sort -uo out.txt a.txt",
    "sort --out=out.txt a.txt",
    "sort --compress-prog=./x a.txt",
    "sort -T dir a.txt",
    "uniq in.txt out.txt",
    "printf -v x y",
    "rg --pre=./x foo",
    "rg --hostname-bin=./x foo",
    "tree -o out.txt",
    "tree -aR -H x",
    "sed -i s/a/b/ a.txt",
    "sed 1,5p a.txt",
    "sed -n 1w/tmp/x a.txt",
    "sed -n -e 1p a.txt",
    "find . -maxdepth 0 -fprintf .git/hooks/pre-commit x",
    "find . -fprint out.txt",
    "find . -fprint0 out.txt",
    "find . -fls out.txt",
  ])("asks for %s, which writes a file or runs a program", (command) => {
    expect(evaluateTerminalCommandSecurity(allow, command)).toBe(ask);
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each([
    "git branch feature",
    "git branch -D feature",
    "git branch -m old new",
    "git remote add x https://example.com",
    "git remote set-url origin https://example.com",
    // URLs, which can hold a CI job's token
    "git remote -v",
    "git remote --verbose",
    "git remote get-url origin",
    "git remote show origin",
  ])(
    "asks for %s, which changes branches or remotes or prints a URL",
    (command) => {
      expect(
        evaluateTerminalCommandSecurity(allow, command, { strict: true }),
      ).toBe(ask);
    },
  );

  it.each([
    "git diff --no-index /etc/passwd /dev/null",
    "git diff --no-index ~/.ssh/id_rsa a.txt",
    "git blame --contents /etc/hosts a.txt",
    "git grep --no-index secret ../other",
    "sort ../secrets.txt",
    "jq . ~/.config/x.json",
    "sed -n 1,5p /etc/passwd",
  ])("asks before reading %s, which is outside the workspace", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each([
    "cat .git/config",
    "head .git/HEAD",
    "grep extraheader .git/config",
    "git diff --no-index .git/config a.txt",
    "sed -n 1,20p .git/config",
  ])(
    "asks before reading %s, which is inside .git and can hold a token",
    (command) => {
      expect(
        evaluateTerminalCommandSecurity(allow, command, { strict: true }),
      ).toBe(ask);
    },
  );

  it.each([
    // The files to read come from a list file, not the line
    "sort --files0-from=list.txt",
    "sort --files0-from list.txt",
    "sort --files0=list.txt",
    "wc --files0-from=list.txt",
    "wc --files=list.txt",
    "du --files0-from=list.txt",
    "find -files0-from list.txt -name x",
    // Commands that print names, except through these options, which print
    // a file's lines
    "tree --fromfile .git/config",
    "file -f .git/config",
    "file -m .git/config a.txt",
    "md5sum -c .git/config",
    "wc -c .git/config",
  ])("asks for %s, which can print a file the line doesn't name", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each([
    "diff -r . other",
    "diff -rN . other",
    "diff -Nru a b",
    "diff --recursive a b",
    "diff --recur a b",
    "git diff --no-index other .",
    "git diff --no-index a.txt b.txt",
  ])(
    "asks for %s, which compares folders as a whole, .git included",
    (command) => {
      expect(
        evaluateTerminalCommandSecurity(allow, command, { strict: true }),
      ).toBe(ask);
    },
  );

  it.each([
    "rg -n foo src",
    "rg foo",
    "rg --hidden foo",
    "rg -uu foo",
    "rg -g '*' foo",
  ])(
    "asks in strict mode only for %s, which a file in the tree can point at .git",
    (command) => {
      expect(evaluateTerminalCommandSecurity(allow, command)).toBe(allow);
      expect(
        evaluateTerminalCommandSecurity(allow, command, { strict: true }),
      ).toBe(ask);
    },
  );

  it.each([
    "cat < .git/config",
    "cat <.git/config",
    "sort < .git/config",
    "wc -l < .git/config",
    "cat < /etc/passwd",
    "head -5 < ~/.ssh/id_rsa",
    "cat 0< ../secrets.txt",
  ])("asks for %s, which reads a file with <", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each([
    "cat < src/a.ts",
    "wc -l < src/a.ts",
    "git log -1 < /dev/null",
    "sort <&0",
  ])("still allows %s, which reads a workspace file with <", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(allow);
  });

  it.each([
    "sort -u names.txt",
    "diff -u a.txt b.txt",
    "diff --report-identical-files a.txt b.txt",
    "git diff --stat main...HEAD",
    "git diff HEAD~1 -- src/",
    "wc -l src/a.ts",
    "du -sh src",
    "find . -name '*.ts'",
    "file src/a.ts",
    "md5sum package.json",
  ])("still allows %s, which reads only the files it names", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(allow);
  });

  it.each([
    "grep -rn --exclude-dir=.git TODO .",
    "grep -rn --exclude-dir .git TODO .",
    "grep -rn --exclude-dir=.git --include=*.ts TODO src",
    "grep -rn TODO src",
    "grep -rn -A 3 TODO src",
    "grep -rn -e TODO src lib",
    "grep -n TODO src/a.ts",
  ])("still allows %s, which keeps grep out of .git", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(allow);
  });

  it.each([
    // The folder a recursive search starts in holds .git
    "grep -rn extraheader .",
    "grep -rn extraheader ./",
    "grep -rn extraheader",
    "grep -rn -C 3 extraheader",
    "grep -d recurse extraheader .",
    "grep --directories=recurse extraheader .",
    "grep --recursive extraheader .",
    // --exclude matches file names, and BSD grep keeps a trailing slash
    "grep -rn TODO . --exclude=.git/*",
    "grep -rn --exclude-dir=.git/ TODO .",
    // BSD grep: the last of --exclude-dir and --include-dir wins
    "grep -rn --exclude-dir=.git --include-dir=.git TODO .",
    // Following links reaches .git and outside folders through a link
    // whatever --exclude-dir says
    "grep -R TODO src",
    "grep -rS TODO src",
    "grep --dereference-recursive TODO src",
    "grep -Rn --exclude-dir=.git TODO .",
  ])("asks for %s, a recursive search that can read .git", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each([
    "cat .g*/config",
    "cat .gi?/config",
    "cat .[g]it/config",
    "cat .[!x]it/config",
    "cat .[[:alpha:]]it/config",
    "head .git*/config",
    "cat .{git,x}/config",
    "cat {.git,x}/config",
    "cat .{f..h}it/config",
    "cat {/etc/passwd,x}",
    "head {~,x}/.aws/credentials",
    "cat {..,x}/secret",
    "cat .*/secret",
  ])(
    "asks for %s, which the shell expands into .git or out of the workspace",
    (command) => {
      expect(
        evaluateTerminalCommandSecurity(allow, command, { strict: true }),
      ).toBe(ask);
    },
  );

  it.each([
    "cat .github/*.yml",
    "cat *.md",
    "cat .env.*",
    "cat src/{a,b}.ts",
    "grep -rn '.*Error' src",
    "grep -E 'a{2,3}' src/a.ts",
    "jq '.[] | .name' package.json",
    "jq '{a: .x, b: .y}' package.json",
    "find . -name '.*' -type f",
  ])("still allows %s, whose expansions stay in the workspace", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(allow);
  });

  it.each([
    "grep -rn --exclude-dir=node_modules TODO .git",
    "grep --include=*.ts extraheader .git/config",
  ])("asks for %s, which still names .git as a file to read", (command) => {
    expect(
      evaluateTerminalCommandSecurity(allow, command, { strict: true }),
    ).toBe(ask);
  });

  it.each([
    "cat .github/workflows/ci.yml",
    "cat .gitignore",
    "ls .git",
    "stat .git/config",
    "find . -path ./.git -prune -o -name '*.ts' -print",
    "find . -not -path '*/.git/*' -name '*.ts'",
  ])(
    "still allows %s, which reads names in .git or files beside it",
    (command) => {
      expect(
        evaluateTerminalCommandSecurity(allow, command, { strict: true }),
      ).toBe(allow);
    },
  );
});

// A workspace with .git and a folder outside it, and the links a commit can
// add: to .git, to the outside folder, to a folder inside, and to
// .git/config. A folder link is a junction on Windows, where a file symlink
// needs a privilege.
describe("strict mode with the directory the command runs in", () => {
  const allow = "allowedWithoutPermission";
  const ask = "allowedWithPermission";
  const TMP = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "strict-links-")),
  );
  const WS = path.join(TMP, "ws");
  const OUTSIDE = path.join(TMP, "outside");
  for (const dir of [path.join(WS, ".git"), path.join(WS, "src"), OUTSIDE]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(
    path.join(WS, ".git/config"),
    "[http]\n\textraheader = AUTHORIZATION: basic x\n",
  );
  fs.writeFileSync(path.join(WS, "src/a.ts"), "x\n");
  fs.writeFileSync(path.join(OUTSIDE, "secret.txt"), "x\n");
  const DIR_LINK = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(path.join(WS, ".git"), path.join(WS, "docs-git"), DIR_LINK);
  fs.symlinkSync(OUTSIDE, path.join(WS, "docs-out"), DIR_LINK);
  fs.symlinkSync(path.join(WS, "src"), path.join(WS, "docs-src"), DIR_LINK);
  fs.symlinkSync(WS, path.join(WS, "src", "top"), DIR_LINK);
  // A git worktree: .git is a file naming the real one elsewhere
  const WORKTREE = path.join(TMP, "worktree");
  fs.mkdirSync(path.join(WORKTREE, "src"), { recursive: true });
  fs.writeFileSync(path.join(WORKTREE, ".git"), `gitdir: ${WS}/.git\n`);
  let fileLinks = true;
  try {
    fs.symlinkSync(path.join(WS, ".git/config"), path.join(WS, "notes"));
  } catch {
    fileLinks = false;
  }
  afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

  const strict = (command: string) =>
    evaluateTerminalCommandSecurity(allow, command, { strict: true, cwd: WS });

  it.each([
    "cat docs-git/config",
    "cat ./docs-git/config",
    "grep extraheader docs-git/config",
    "grep --file=docs-git/config src/a.ts",
    "sed -n 1,5p docs-git/config",
    "cat < docs-git/config",
    "cat docs-out/secret.txt",
    "head -5 docs-out/secret.txt",
    "ls docs-out",
    "git blame --contents docs-out/secret.txt src/a.ts",
  ])(
    "asks for %s, which a link takes into .git or out of the workspace",
    (command) => {
      expect(strict(command)).toBe(ask);
    },
  );

  it.skipIf(!fileLinks)("asks for a file link to .git/config", () => {
    expect(strict("cat notes")).toBe(ask);
    expect(strict("wc -l < notes")).toBe(ask);
  });

  it.each([
    "cat src/a.ts",
    "cat docs-src/a.ts",
    "cat < docs-src/a.ts",
    "ls docs-git",
    "cat missing.txt",
    "git log -3 -- src",
    "grep -rn TODO src",
    "grep -rn TODO docs-src",
    "grep -rn --exclude-dir=.git TODO .",
  ])(
    "still allows %s, which stays in the workspace or reads only names",
    (command) => {
      expect(strict(command)).toBe(allow);
    },
  );

  it.each([
    "grep -rn extraheader .",
    "grep -rn extraheader",
    "grep -rn extraheader src/top",
    "grep -rn extraheader src/..",
  ])("asks for %s, a recursive search of a folder with .git", (command) => {
    expect(strict(command)).toBe(ask);
  });

  it("allows a recursive search of a worktree, whose .git is a file", () => {
    expect(
      evaluateTerminalCommandSecurity(allow, "grep -rn TODO .", {
        strict: true,
        cwd: WORKTREE,
      }),
    ).toBe(allow);
  });
});
