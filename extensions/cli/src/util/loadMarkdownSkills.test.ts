import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./loadMarkdownSkills.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./loadMarkdownSkills.js")>();
  return {
    ...mod,
  };
});

vi.mock("../env.js", () => ({
  env: {
    continueHome: "/mock/home/.continue",
  },
}));

describe("loadMarkdownSkills", () => {
  let tmpDir: string;
  let originalCwd: string;
  let fs: typeof import("fs");
  let path: typeof import("path");
  let loadMarkdownSkills: typeof import("./loadMarkdownSkills.js").loadMarkdownSkills;

  beforeEach(async () => {
    fs = await import("fs");
    path = await import("path");
    const mod = await import("./loadMarkdownSkills.js");
    loadMarkdownSkills = mod.loadMarkdownSkills;

    originalCwd = process.cwd();
    const os = await import("os");
    tmpDir = path.join(os.tmpdir(), "skills-test");
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    fs.mkdirSync(tmpDir, { recursive: true });
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns empty skills when no skills directories exist", async () => {
    const result = await loadMarkdownSkills();
    expect(result.skills).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("loads a valid skill with files from .continue/skills", async () => {
    const skillDir = path.join(tmpDir, ".continue", "skills", "my-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---
name: Test Skill
description: A test skill
---

# Test Skill Content

This is the skill body.
`,
    );
    fs.writeFileSync(path.join(skillDir, "helper.ts"), "// helper code");
    fs.writeFileSync(path.join(skillDir, "data.json"), "{}");

    const result = await loadMarkdownSkills();
    expect(result.errors).toEqual([]);
    expect(result.skills).toHaveLength(1);
    expect(result.skills[0].name).toBe("Test Skill");
    expect(result.skills[0].description).toBe("A test skill");
    expect(result.skills[0].content).toContain("Test Skill Content");
    expect(result.skills[0].files).toHaveLength(2);
    expect(result.skills[0].files).not.toContain(
      expect.stringContaining("SKILL.md"),
    );
  });

  it("lists a skill read from another folder by paths the tools can open", async () => {
    // A cn review worker reads skills from the base commit's copy, while its
    // tools resolve paths against the worktree it runs in
    const { setProjectConfigDir } = await import("../projectConfigDir.js");
    const configDir = fs.mkdtempSync(path.join(tmpDir, "..", "skills-base-"));
    const skillDir = path.join(configDir, ".claude", "skills", "fix");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: fix\ndescription: Fix it\n---\nBody\n",
    );
    fs.writeFileSync(path.join(skillDir, "guide.md"), "guide");
    setProjectConfigDir(configDir);
    try {
      const { skills } = await loadMarkdownSkills();

      expect(skills).toHaveLength(1);
      expect(skills[0].path).toBe(path.join(skillDir, "SKILL.md"));
      expect(skills[0].files).toEqual([path.join(skillDir, "guide.md")]);
      expect(fs.readFileSync(path.resolve(skills[0].files[0]), "utf-8")).toBe(
        "guide",
      );
    } finally {
      setProjectConfigDir(undefined);
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("returns error for invalid frontmatter", async () => {
    const skillDir = path.join(tmpDir, ".continue", "skills", "bad-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---
name: ""
---
Missing description
`,
    );

    const result = await loadMarkdownSkills();
    expect(result.skills).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].fatal).toBe(false);
  });

  it("loads multiple skills from different directories", async () => {
    const skill1Dir = path.join(tmpDir, ".continue", "skills", "skill-1");
    const skill2Dir = path.join(tmpDir, ".continue", "skills", "skill-2");
    fs.mkdirSync(skill1Dir, { recursive: true });
    fs.mkdirSync(skill2Dir, { recursive: true });

    const skillContent = (name: string) => `---
name: ${name}
description: Description for ${name}
---
Content
`;
    fs.writeFileSync(
      path.join(skill1Dir, "SKILL.md"),
      skillContent("Skill One"),
    );
    fs.writeFileSync(
      path.join(skill2Dir, "SKILL.md"),
      skillContent("Skill Two"),
    );

    const result = await loadMarkdownSkills();
    expect(result.skills).toHaveLength(2);
    const names = result.skills.map((s) => s.name).sort();
    expect(names).toEqual(["Skill One", "Skill Two"]);
  });

  it("lists skills in the order their files were found, however the reads finish", async () => {
    const fsPromises = (await import("fs/promises")).default;
    for (const name of ["a", "b", "c"]) {
      const dir = path.join(tmpDir, ".continue", "skills", `skill-${name}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        `---\nname: Skill ${name}\ndescription: d\n---\nContent\n`,
      );
    }

    // The last file found finishes reading first, then each earlier one,
    // once the loader has handled the one after it
    const readFile = fsPromises.readFile;
    const order: string[] = [];
    const gates = [0, 1, 2].map(() => Promise.withResolvers<void>());
    gates[2].resolve();
    const spy = vi
      .spyOn(fsPromises, "readFile")
      .mockImplementation(async (file, options) => {
        const index = order.push(String(file)) - 1;
        const content = await readFile(file, options);
        await gates[index].promise;
        setImmediate(() => gates[index - 1]?.resolve());
        return content;
      });

    const result = await loadMarkdownSkills();
    spy.mockRestore();

    expect(result.skills.map((skill) => skill.path)).toEqual(
      order.map((file) => path.relative(process.cwd(), file)),
    );
  });
});
