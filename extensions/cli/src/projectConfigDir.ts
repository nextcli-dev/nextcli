/**
 * Where a run reads the project's instructions, rules, skills and subagents:
 * AGENTS.md (or AGENT.md, CLAUDE.md, CODEX.md), .continue/rules,
 * .claude/rules, .continue/skills, .claude/skills and .claude/agents. That is the working directory, except
 * in a cn review worker: it reads the base commit's copies, so the change
 * under review can't write its reviewer's instructions.
 *
 * Set on every initializeServices, so a run without one gets the working
 * directory.
 */
let configDir: string | undefined;

export function setProjectConfigDir(dir: string | undefined): void {
  configDir = dir;
}

export function projectConfigDir(): string {
  return configDir ?? process.cwd();
}
