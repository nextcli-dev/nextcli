# AGENTS.md: extensions/cli

The `cn` CLI. Read the [root AGENTS.md](../../AGENTS.md) first for goals, rules and the CI checks. This file covers only the CLI.

## Where things are

- `src/projectEnv.ts` and `src/workspaceTrust.ts`: called from the `preAction` hook in `src/index.ts`, once the command is known. They decide whether the working directory is trusted and load the project's `.env` files only from a trusted folder; `~/.continue/.env` loads in every folder.
- `src/index.ts`: entry point and commands. `-p/--print` runs headless. With no flag it starts the Ink TUI (`src/ui/`).
- `src/commands/`: `chat`, `review` (and `review/`), `checks`, `ls`, `cleanup`. Shared flags are in `BaseCommandOptions.ts` and `src/shared-options.ts`.
- `src/stream/`: the agent loop (`streamChatResponse.ts`, `handleToolCalls.ts`) and the turn, token and cost limits (`agentLoopLimits.ts`).
- `src/tools/`: built-in tools. A new tool goes in `builtInToolNames.ts`, `allBuiltIns.ts`, `getAllAvailableTools` in `index.tsx` (what a run is offered) and `src/permissions/defaultPolicies.ts`. `history.ts` holds `SearchHistory` and `ReadHistory`, over the session transcripts that `@nextcli/context/sessions` writes.
- `src/subagent/`: the Subagent tool's run. `get-agents.ts` lists the subagents (agent files from `agentFiles.ts`, config.yaml models), `executor.ts` runs a child with its own run context, permissions and budget, `slots.ts` caps how many run at once (`--max-subagents`), `background.ts` holds the ones the main agent doesn't wait for (`cn -p` only; the loop's side is `src/stream/backgroundReports.ts`), and `transcript.ts` and `usage.ts` record what it did. The contract (name, parameters, result format, definition parser) is in `packages/subagent`. The tool itself is `src/tools/subagent.ts`, offered only when a subagent is defined and the session's permissions offer it.
- `src/context/`: the context-window snapshot behind `/context`, the status bar and the trace.
- `src/checkpoint/`: checkpoint compaction, the default (`NEXTCLI_COMPACTION=legacy` goes back to one summary of everything): the mode switch, the usage anchor and engine state per conversation, the cut, prompt and checkpoint item, the room a request gives up for its answer before it is cut (`answerRoom.ts`), and the summary prepared in the background (`preparation.ts`: started while tools run on a window that leaves it a head start, committed once ready past the threshold and awaited only when the request can't go out without it, kept between messages in the TUI and `cn serve`). The summary request itself is `src/compactionRequest.ts`. The engine itself is in `packages/context/src/compaction/`; `compactChatHistory` (`src/compaction.ts`) branches into it.
- `src/permissions/`: tool policies, with defaults and `--readonly` (plan mode) in `defaultPolicies.ts`.
- `src/services/`: config, models, MCP, permissions and the rest, wired through `ServiceContainer.ts`.
- `stubs/jsdom.js`: `build.mjs` aliases `jsdom` to this linkedom wrapper, so the bundle has no jsdom; `@nextcli/fetch/page` runs on it. The build fails if jsdom gets back in. The extension keeps jsdom.
- `src/systemMessage.ts`: builds the system prompt. It loads the first of `AGENTS.md`, `AGENT.md`, `CLAUDE.md` or `CODEX.md` from `projectConfigDir()` (`src/projectConfigDir.ts`): the working directory, or in a `cn review` worker the base commit's copies (`src/commands/review/baseConfig.ts`), as for rules and skills.

## Build and test

Build the CLI packages first (`npm run build:local-deps`). Then, here:

- `npm run lint`: `tsc --noEmit`, eslint, and `check-core-boundary.mjs` (no `core` import or dependency here or in a linked package)
- `npm run build`: validates and bundles into `dist/`
- `npm test`: Vitest unit tests. Use `npm test -- <path or pattern>` for some of them.
- `npm run test:smoke` and `npm run test:e2e`: run against `dist/`, so build first
- `node dist/index.js`: run the built CLI
