import type { BackgroundSubagent } from "@nextcli/subagent";

import { registerAbortController } from "../util/abortRegistry.js";

interface Started extends BackgroundSubagent {
  controller: AbortController;
  /** Resolves once its report is there */
  ended: Promise<void>;
  report?: string;
}

/**
 * The main session's background subagents, oldest first. Each stays until its
 * report is taken: added to the conversation, or returned by StopSubagent.
 */
const subagents = new Map<string, Started>();
let count = 0;

/** setTimeout takes no longer delay: it would fire at once */
const MAX_DELAY_MS = 2 ** 31 - 1;

/**
 * Starts a subagent that nothing waits for. It has a controller of its own:
 * interrupting the turn leaves it running, and exiting stops it.
 *
 * @param run resolves to the subagent's report, however it ends
 */
export function startInBackground(
  subagent: Omit<BackgroundSubagent, "id">,
  run: (
    subagent: BackgroundSubagent,
    controller: AbortController,
  ) => Promise<string>,
): BackgroundSubagent {
  const { name, task } = subagent;
  const id = `subagent_${++count}`;
  const controller = new AbortController();
  const unregister = registerAbortController(controller);
  const started: Started = {
    id,
    name,
    task,
    controller,
    ended: run({ id, name, task }, controller)
      .then((report) => {
        started.report = report;
      })
      .finally(unregister),
  };
  subagents.set(id, started);
  return { id, name, task };
}

const unfinished = () =>
  [...subagents.values()].filter(({ report }) => report === undefined);

/** The background subagents that still run, or wait for a slot to */
export function runningSubagents(): BackgroundSubagent[] {
  return unfinished().map(({ id, name, task }) => ({ id, name, task }));
}

/** Whether a background subagent runs, or has a report nobody took yet */
export function hasBackgroundSubagents(): boolean {
  return subagents.size > 0;
}

/** The reports that came since the last call, oldest subagent first */
export function takeReports(): string[] {
  const reports: string[] = [];
  for (const { id, report } of [...subagents.values()]) {
    if (report !== undefined) {
      reports.push(report);
      subagents.delete(id);
    }
  }
  return reports;
}

/**
 * Stops a background subagent and takes its report: the last text it finished
 * writing, or its whole report when it had ended. Undefined for an unknown id.
 */
export async function stopSubagent(id: string): Promise<string | undefined> {
  const subagent = subagents.get(id);
  if (!subagent) {
    return undefined;
  }
  // Taken here, so the conversation doesn't get it a second time
  subagents.delete(id);
  subagent.controller.abort();
  await subagent.ended;
  return subagent.report;
}

/**
 * Stops the ones that still run. Their reports are there to take after it:
 * each ends soon, since its model call and its slow tools get its signal.
 */
export async function stopSubagents(): Promise<void> {
  const running = unfinished();
  for (const { controller } of running) {
    controller.abort();
  }
  await Promise.all(running.map(({ ended }) => ended));
}

/**
 * Waits for every background subagent. The ones that still run when `signal`
 * is aborted, or at `until` (milliseconds since the epoch), are stopped.
 */
export async function waitForSubagents(
  signal: AbortSignal,
  until?: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let stopWaiting = () => {};
  const cutShort = new Promise<void>((resolve) => {
    stopWaiting = resolve;
    signal.addEventListener("abort", stopWaiting, { once: true });
    if (until !== undefined) {
      const delay = Math.max(0, until - Date.now());
      timer = setTimeout(resolve, Math.min(delay, MAX_DELAY_MS));
    }
  });
  if (!signal.aborted) {
    await Promise.race([
      Promise.all(unfinished().map(({ ended }) => ended)),
      cutShort,
    ]);
  }
  clearTimeout(timer);
  signal.removeEventListener("abort", stopWaiting);
  await stopSubagents();
}
