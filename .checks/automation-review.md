---
name: Automation Review
description: Check whether tests exercise production behavior and catch distinct regressions
paths:
  - "extensions/**"
  - "core/**"
  - "gui/src/**"
  - "packages/**"
  - "scripts/ci/**"
  - "**/*.test.*"
  - "**/*.vitest.*"
  - "**/*.spec.*"
  - "**/test/**"
  - "**/tests/**"
  - "**/e2e/**"
---

Review test effectiveness, not test count. For each changed behavior or test group, identify the contract, the production entry point actually reached, the observation asserted and one plausible wrong implementation. Would the test still pass? Reason from the code; do not edit, revert or run anything.

1. Follow the import or rendered component through mocks to the assertion. Look for a private copy of the function under test, expected values computed by the same algorithm, mocks supplying the answer, source-text checks, unawaited assertions or a suite the configured runner never discovers. A fake at an external boundary is fine when the real decision still runs.
   - Substitute one wrong production result. If a test looks for a marker anywhere in a request, put it on both the intended and an unintended field. Which assertion would fail? Trace who sets each field through the caller and adapter. A positive match does not prove exclusion.
   - For timing tests, trace which clocks, frames and pending timers advance together. An immediate jump to the final value can satisfy an upper bound on update count. Check that a required intermediate observation would actually be missed.
2. Compare nearby tests when permitted. Name the existing case before calling a new one redundant. Compare inputs, path, observation and failure mode. Preserve distinct boundaries, platforms, run modes and integration wiring. Similar setup alone is not duplication. A regression test for an existing contract need not fail on the current base.
3. For changed production behavior, look for an important uncovered outcome, including a legitimate request through a tightened guard. Cite the specific regression that survives existing assertions. Do not infer missing coverage just because the diff has no test file or the surrounding suite is inaccessible.
4. Check whether shared state, leaked timers or arbitrary sleeps make results depend on order or timing. Identify a concrete interleaving, not a general dislike of mocks or timeouts.

Anchor each finding to a changed test or behavior. Explain which wrong result stays green or which valid run flakes. Recommend the smallest replacement assertion through a real caller, or name the equivalent test and what to merge or remove without losing coverage. Group one copied helper's cases together. Do not claim a run or suggest deleting a unique check. PASS if no concrete gap is demonstrated.
