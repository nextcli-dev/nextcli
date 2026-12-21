---
name: Review
description: Find observable regressions in behavior, reliability and API contracts
paths:
  - "core/**"
  - "extensions/**"
  - "gui/src/**"
  - "packages/**"
  - "scripts/**"
---

Review as a caller of the changed code. Find a real input or event sequence for which this diff produces the wrong result. Start with changed defaults, removed branches and new return values, not the largest file.

1. Pick a changed value or event. Locate its producer and the caller that acts on it, including adapters across files where reads are permitted. Compare the same input on both sides of the diff. A type match alone does not establish the contract.
2. Try a second request after a successful first one. For example, a search for A fills the list, then B succeeds with zero matches. Substitute the empty result into the actual merge, cache and rendering branches. Which items, if any, are shown for B? Check whether the fallback is intended for empty results or only for pending or failed requests.
3. For async changes, follow a late completion, cancellation, failure or retry. For a timer, put two events on a timeline: let the first finish, then start the second just inside the promised interval. Does rearming preserve the last update time? Check units, cleanup and the next observable effect, not just the final state.
4. Try to disprove the issue with the caller's guard, a second consumer, or a test that exercises this exact input. Drop it if unreachable, intentional, already fixed or dependent on an unsupported caller. Unchanged code can explain the impact but is not itself a finding.

Anchor each finding to the responsible changed line. Name the caller, trigger, expected versus actual result and smallest correction. Report each root cause once, most consequential first. Leave test quality to automation-review, cross-stage agent lifecycle to architect, and privacy or permission policy to security-review. Do not report style or speculative hardening. No demonstrated defect means PASS.
