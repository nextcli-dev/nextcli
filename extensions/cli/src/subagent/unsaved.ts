import { settledWithin } from "../util/settledWithin.js";

/**
 * How long cn's exit waits for stopped subagents to save their transcripts.
 * A stopped one settles at once; a tool that ignores the interrupt must not
 * hold the exit.
 */
const STOPPED_SUBAGENT_WAIT_MS = 2_000;

/** The subagent runs, waited for or in the background, still to be saved */
const unsaved = new Set<Promise<unknown>>();

/** A run that ends once its transcript is saved */
export function trackSubagentRun<T>(run: Promise<T>): Promise<T> {
  unsaved.add(run);
  const forget = () => unsaved.delete(run);
  run.then(forget, forget);
  return run;
}

/** Before cn exits, after every run was interrupted: waits for their transcripts */
export function subagentsSaved(): Promise<void> {
  return settledWithin([...unsaved], STOPPED_SUBAGENT_WAIT_MS);
}
