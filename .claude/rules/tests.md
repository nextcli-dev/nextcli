---
name: Tests
description: How tests in nextcli must be written so they catch regressions
alwaysApply: false
globs:
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "**/*.vitest.ts"
  - "**/test/**"
  - "**/e2e/**"
paths:
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "**/*.vitest.ts"
  - "**/test/**"
  - "**/e2e/**"
---

# Tests

- **Prove it can fail.** Revert the code change a test covers and run it: it must fail. Say so in the PR's Tests section.
- **Go through the real entry point** a user or caller hits (the command, the tool, the exported function), not only a private helper fed hand-built input.
- **Cover every input form and a negative case:** relative and absolute paths, `~`, `file://`, Windows `\` and short names (`RUNNER~1`, compare through `realpath`), CRLF, the run modes that differ.
- **Assert the behavior, not the old implementation.** No matrices asserting that a new path equals the old one: they add lines without checking what a user gets.
- **Clean up.** Timers, listeners and subscriptions stop on unmount or teardown (`useElementSize` broke `gui` CI twice).
- **No sleeps or retries.** Wait for the state you need. Timing assertions leave room for slow Windows runners.
- **Catalog values come from the pinned copy.** Tests read `packages/llm-info/test/catalog.ts`, not the models.dev snapshot the weekly `sync-models` PR rewrites, so a test may pin its values. Only the two golden tests read the live snapshot. Import `CATALOG` from `@nextcli/llm-info/dist/generated/catalog.js` (the configs alias it), never from `src/generated`. Need newer data: `npm run pin-test-catalog`, and fix the tests it changes in the same PR.
- **e2e stays a thin smoke test** of what needs a real VS Code. Logic goes in the Vitest suites. A failing e2e test is fixed, never skipped or quarantined.
