/**
 * Review worker - runs in a forked process.
 *
 * Receives configuration via IPC, initializes services,
 * runs the agent in the worktree, then captures the diff
 * and sends results back via IPC.
 */

import * as fs from "fs";

import { parseMarkdownRule } from "@nextcli/config-yaml";

import type { PermissionOverrides } from "../../flags/flagProcessor.js";
import {
  initializeServices,
  getService,
  services,
  SERVICE_NAMES,
} from "../../services/index.js";
import type { ModelServiceState } from "../../services/types.js";
import { AgentLoopLimitError } from "../../stream/agentLoopLimitError.js";
import {
  configureAgentLoopLimits,
  getLimitReached,
  type AgentLoopLimitKind,
} from "../../stream/agentLoopLimits.js";
import { streamChatResponse } from "../../stream/streamChatResponse.js";
import { requireFinalAnswer } from "../../stream/turnContinuation.js";
import { setSessionEffort } from "../../util/modelSettings.js";

import type { DiffContext } from "./diffContext.js";
import { parseVerdict, VERDICT_FORMAT, type Verdict } from "./verdict.js";
import { captureWorktreeDiff } from "./worktree.js";

export interface WorkerConfig {
  /** Hub slug or local file path for the agent */
  agentSource: string;
  /** Path to the worktree */
  worktreePath: string;
  /** Diff context for the prompt */
  diffContext: DiffContext;
  /**
   * The base commit's AGENTS.md, rules and skills, read instead of the
   * worktree's (src/projectConfigDir.ts)
   */
  projectConfigDir?: string;
  /**
   * CLI options passed through: the ones that scope the run (--config,
   * --org, --rule), restrict the worker (--readonly, --exclude, --ask) and
   * set its limits (--max-*, --effort). --allow, --pass-env and the like
   * never reach it.
   */
  options: {
    config?: string;
    org?: string;
    rule?: string[];
    /** A read-only review: plan mode, and the check answers with a verdict */
    readonly?: boolean;
    exclude?: string[];
    ask?: string[];
    maxTurns?: string;
    maxSessionTokens?: string;
    maxCost?: string;
    maxTime?: string;
    effort?: string;
  };
}

export interface WorkerResult {
  patch: string;
  agentOutput: string;
  duration: number;
  error?: string;
  /** The --max-* limit that ended the run early, if one did */
  limitReached?: AgentLoopLimitKind;
  /** A read-only check's answer */
  verdict?: Verdict;
}

const WRITE_TOOLS = ["Edit", "MultiEdit", "Write"];
/** The worktree's .git file points git at its repository; never write it */
const GIT_DIR_PATTERNS = [".git", ".git/**", "**/.git", "**/.git/**"];

/**
 * The worker's tool rules: the operator's --exclude and --ask, then the
 * write tools for paths inside the worktree (the working directory) only.
 * A path rule is checked at call time against the path as written and its
 * real path, so an absolute path, `..` or a symlink that leads out of the
 * worktree falls through to the closed headless default and is refused.
 * Excludes come first, so `--exclude Write` wins over the allow. Read, List,
 * Diff and Search open only paths inside the worktree and the base config
 * snapshot (confineReads), so a check can't quote a file from elsewhere on
 * the machine, such as a key, into its review.
 */
export function workerPermissionOverrides(
  options: Pick<WorkerConfig["options"], "readonly" | "exclude" | "ask">,
): PermissionOverrides {
  if (options.readonly) {
    // Plan mode: Edit, MultiEdit and Write never run, whatever the rules say
    return {
      mode: "plan",
      exclude: options.exclude,
      ask: options.ask,
      confineReads: true,
    };
  }
  return {
    exclude: [
      ...(options.exclude ?? []),
      ...WRITE_TOOLS.flatMap((tool) =>
        GIT_DIR_PATTERNS.map((pattern) => `${tool}(${pattern})`),
      ),
    ],
    ask: options.ask,
    allow: WRITE_TOOLS.map((tool) => `${tool}(**)`),
    confineReads: true,
  };
}

/**
 * Build the review prompt that gets prepended to the agent's own instructions.
 */
function buildReviewPrompt(diffContext: DiffContext, readonly = false): string {
  const fileList = diffContext.changedFiles.map((f) => `- ${f}`).join("\n");

  let prompt = `You are a code review agent. Your job is to review ONLY the changed lines in the diff below and check them against your review rules.

## Scope — READ THIS CAREFULLY
- You MUST only review the files and lines shown in the diff.
- Do NOT read, scan, or report on files outside the diff.
- Do NOT report pre-existing issues in unchanged code — even in files that appear in the diff, only the changed lines are in scope.
- If you need surrounding context to understand a change, you may read that file, but you must NOT flag issues in the unchanged parts.

## Changes (base: ${diffContext.baseBranch})
### Changed files
${fileList || "(no files changed)"}

### Diff
\`\`\`diff
${diffContext.diff || "(no diff available)"}
\`\`\`
`;

  if (diffContext.truncated) {
    prompt += `\nNote: The diff was truncated due to size. You may use Read tool to view the full content of the changed files listed above — but do NOT explore beyond them.\n`;
  }

  if (readonly) {
    prompt += `
## Rules
- You are in a temporary worktree. Dependencies (node_modules, etc.) are not installed.
- This is a read-only review: do not edit any file.
- ONLY flag issues that exist in the changed lines of the diff, and only violations of your specific review rules.

${VERDICT_FORMAT}
`;
    return prompt;
  }

  prompt += `
## Rules
- You are in a temporary worktree. Dependencies (node_modules, etc.) are not installed.
- ONLY flag issues that exist in the changed lines of the diff.
- ONLY make edits to files listed in the changed files above, and only to fix violations of your specific review rules in the changed code.
- Do NOT make general improvements, refactoring, documentation changes, or style fixes.
- If there are no violations in the changed code, do NOT edit any files. State that no issues were found and exit.
`;

  return prompt;
}

/**
 * Load the agent's instructions from a local markdown file, without its
 * frontmatter: name and paths are for choosing the check, not for the model
 */
export function loadLocalAgentInstructions(filePath: string): string {
  try {
    return parseMarkdownRule(fs.readFileSync(filePath, "utf-8")).markdown;
  } catch {
    return "";
  }
}

/**
 * Entry point for the forked worker process.
 * Listens for IPC messages from the orchestrator.
 */
export async function runReviewWorker(): Promise<void> {
  if (typeof process.send !== "function") {
    console.error(
      "Error: review worker must be run as a forked process (via cn review).",
    );
    process.exit(1);
  }

  process.on("message", async (msg: { type: string; config: WorkerConfig }) => {
    if (msg.type !== "run-review") return;

    const { config } = msg;
    const startTime = Date.now();

    try {
      // Change working directory to the worktree
      process.chdir(config.worktreePath);

      // Each check has its own --max-* limits, as a cn -p run would
      configureAgentLoopLimits(config.options);
      setSessionEffort(config.options.effort?.toLowerCase());
      // A read-only check must end with its verdict, as cn -p --format json
      // must end with an answer
      requireFinalAnswer(!!config.options.readonly);

      // The worker fixes the changed files in a worktree, and the diff under
      // review is untrusted: the closed headless defaults (no MCP tools, no
      // Fetch, Bash only for commands terminal-security approves on its own)
      // plus the three write tools inside the worktree.
      await initializeServices({
        options: {
          config: config.options.config,
          org: config.options.org,
          rule: config.options.rule,
        },
        headless: true,
        projectConfigDir: config.projectConfigDir,
        toolPermissionOverrides: workerPermissionOverrides(config.options),
      });

      // Get model service
      const modelState = await getService<ModelServiceState>(
        SERVICE_NAMES.MODEL,
      );

      if (!modelState.model || !modelState.llmApi) {
        throw new Error("Failed to initialize model service");
      }

      // Build the review prompt
      const reviewPrompt = buildReviewPrompt(
        config.diffContext,
        config.options.readonly,
      );

      // Load agent-specific instructions if it's a local file
      let agentInstructions = "";
      if (
        config.agentSource.endsWith(".md") &&
        fs.existsSync(config.agentSource)
      ) {
        agentInstructions = loadLocalAgentInstructions(config.agentSource);
      }

      // Build the user prompt parts and add to ChatHistoryService
      // so streamChatResponse picks them up via refreshChatHistoryFromService
      const chatHistorySvc = services.chatHistory;

      const promptParts: string[] = [];
      if (agentInstructions) {
        promptParts.push(`## Agent Instructions\n\n${agentInstructions}`);
      }
      promptParts.push(reviewPrompt);

      const userMessage = promptParts.join("\n\n");
      chatHistorySvc.addUserMessage(userMessage);

      const chatHistory = chatHistorySvc.getHistory();

      // Collect agent text output
      let agentOutput = "";

      // Run the agent
      const abortController = new AbortController();
      const response = await streamChatResponse(
        chatHistory,
        modelState.model,
        modelState.llmApi,
        abortController,
      );

      agentOutput = response || "";

      // Capture the diff of changes the agent made
      const patch = captureWorktreeDiff(config.worktreePath);

      const limitReached = getLimitReached();
      const parsed = config.options.readonly
        ? parseVerdict(agentOutput)
        : undefined;
      // A check a limit stopped didn't look at everything, whatever it says
      const verdict =
        parsed && limitReached ? { ...parsed, complete: false } : parsed;
      const result: WorkerResult = {
        patch,
        agentOutput,
        duration: (Date.now() - startTime) / 1000,
        ...(limitReached && { limitReached }),
        ...(verdict && { verdict }),
        ...(config.options.readonly &&
          !verdict && { error: "The check answered without a verdict." }),
      };

      process.send!({ type: "result", result });
    } catch (e: any) {
      const limitReached =
        e instanceof AgentLoopLimitError ? e.limit : getLimitReached();
      const result: WorkerResult = {
        patch: "",
        agentOutput: "",
        duration: (Date.now() - startTime) / 1000,
        error: e.message || String(e),
        ...(limitReached && { limitReached }),
      };

      process.send!({ type: "result", result });
    }
  });

  // Signal ready
  process.send!({ type: "ready" });
}
