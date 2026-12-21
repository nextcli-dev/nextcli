---
name: Architect
description: Trace state, work and budget across agent turns, tools, compaction, subagents and CI jobs
paths:
  - "extensions/cli/src/**"
  - "extensions/vscode/src/**"
  - "core/**"
  - "gui/src/redux/**"
  - "packages/context/**"
  - "packages/openai-adapters/**"
  - "packages/llm-info/**"
  - ".github/workflows/**"
  - "scripts/ci/**"
---

Review the pipeline as a whole. Start with **reachability before and after**. When a changed check, default or identifier lets a previously rejected operation run, trace its downstream effects in the newly enabled mode. A failure in an unchanged helper counts only if this diff makes it reachable: anchor it to the changed enabling line and explain why the old path stopped earlier.

Select the relevant handoff below. Trace a normal run and an adverse ordering through the caller, state owner and next consumer. Where permitted, look up their definitions together across files. Compare the actual state each stage reads before and after the change. Stop exploring unrelated paths once the sequence is clear.

- **Context and compaction:** try a second cut with a prior summary, a tool pair and an oversized latest turn. Compare the planner's retained items to the provider request after any later pruning, including added instructions and tool schemas. Which user intent and prior facts survive on resume? Check whether a late summary can replace newer history after an edit or switch.
- **Tools and children:** trace a mixed batch through scheduling, preparation, approval and execution. For example, B reads a file, A changes it, then B writes based on its earlier read. A queue around writes alone does not order the reads. Check for a re-read or version guard. For concurrent children finishing in reverse order, check shared state restoration and one result per call in the affected run mode.
- **Reliability and cost:** for each new wait, compare worst-case user-visible latency before and after. Place cancellation just after a timer, retry or stream starts. Which event wakes it? A bounded retry can still block a previously immediate exit for the rest of its delay. Quantify the delay from code; do not confuse a request timeout with a shutdown deadline. Check that retries and background work are counted once against the right limits. For performance, identify the repeated work and what makes it grow.
- **CI:** follow event and revision selection through filters, job dependencies, artifacts and final status. Test a skipped, cancelled or failed prerequisite. Can the wrong revision be reviewed or an incomplete job be reported as successful?

Try to refute each issue with the existing ordering, cleanup or fallback. Report only a failure introduced or newly reachable through a changed line. Give the shortest event sequence, broken invariant, observable consequence and minimal repair. One finding per root cause. No design preferences, style, isolated logic bugs or permissions advice. PASS if no handoff breaks.
