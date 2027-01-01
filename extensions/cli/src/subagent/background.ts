import { EventEmitter } from "node:events";

import type { BackgroundSubagent, SubagentUsage } from "@nextcli/subagent";

import type { AgentLoopBudget } from "../stream/agentLoopLimits.js";
import { registerAbortController } from "../util/abortRegistry.js";

/** One Subagent call's run, waited for or in the background */
export interface SubagentTask {
  /** Set once it runs in the background */
  id?: string;
  name: string;
  /** The call's description of its task */
  task: string;
  /** The main session's Subagent call that started it */
  toolCallId: string;
  controller: AbortController;
  /** When it started, in milliseconds since the epoch */
  startedAt: number;
  /** What it has shown so far: its text and tool calls */
  progress: string;
  /** What its model calls used so far */
  usage: SubagentUsage;
  /** The run that started it, whose limits it counts against */
  budget?: AgentLoopBudget;
}

interface Started extends SubagentTask {
  id: string;
  /** Resolves once its report is there */
  ended: Promise<void>;
  report?: string;
  /** Stopped by the user: its report doesn't wake the main agent */
  stoppedByUser?: boolean;
}

/**
 * The main session's background subagents, oldest first. Each stays until its
 * report is taken: added to the conversation, or returned by StopSubagent.
 */
const subagents = new Map<string, Started>();
let count = 0;

/** setTimeout takes no longer delay: it would fire at once */
const MAX_DELAY_MS = 2 ** 31 - 1;

const CHANGED = "changed";
const changes = new EventEmitter();

/**
 * Calls `listener` when a background subagent starts, shows progress, ends,
 * or has its report taken, until the returned function is called
 */
export function onSubagentsChanged(listener: () => void): () => void {
  changes.on(CHANGED, listener);
  return () => changes.off(CHANGED, listener);
}

let outliveRuns = false;

/**
 * The terminal UI and cn serve: background subagents go on after the run that
 * started them, and a report that comes between runs starts one. In `cn -p`,
 * a run waits for them before it ends.
 */
export function keepSubagentsAcrossRuns(): void {
  outliveRuns = true;
}

export function subagentsOutliveRuns(): boolean {
  return outliveRuns;
}

/** For tests */
export function resetSubagentLifetime(): void {
  outliveRuns = false;
}

/** Ids up to this number are in the conversation already: a resumed one's */
export function skipSubagentIds(upTo: number): void {
  count = Math.max(count, upTo);
}

/**
 * Leaves a running subagent to the background: nothing waits for it. Its
 * controller is its own from now on, so interrupting the turn leaves it
 * running, and exiting stops it.
 *
 * @param report called once the task has its id. Resolves to the report,
 * however the subagent ends.
 */
export function keepInBackground(
  task: SubagentTask,
  report: () => Promise<string>,
): BackgroundSubagent {
  const id = `subagent_${++count}`;
  const unregister = registerAbortController(task.controller);
  task.id = id;
  // The same object, so its progress and usage are seen here too
  const started: Started = Object.assign(task, {
    id,
    ended: report()
      .then((text) => {
        started.report = text;
      })
      .finally(() => {
        unregister();
        changes.emit(CHANGED);
      }),
  });
  subagents.set(id, started);
  changes.emit(CHANGED);
  return { id, name: task.name, task: task.task };
}

/** Notes what a background subagent shows, for the panel and /jobs */
export function showSubagentProgress(task: SubagentTask, output: string): void {
  task.progress = output;
  changes.emit(CHANGED);
}

const unfinished = () =>
  [...subagents.values()].filter(({ report }) => report === undefined);

/** The background subagents that still run, or wait for a slot to */
export function runningSubagents(): BackgroundSubagent[] {
  return unfinished().map(({ id, name, task }) => ({ id, name, task }));
}

export enum BackgroundSubagentState {
  /** It works, waits for a slot, or waits for an approval */
  Running = "running",
  /** It ended, and its report waits for the main agent's next call */
  Reported = "reported",
  /** The user stopped it, which the main agent is told at its next call */
  Stopped = "stopped",
}

/** A background subagent as the panel and /jobs show it */
export interface BackgroundSubagentView extends BackgroundSubagent {
  state: BackgroundSubagentState;
  toolCallId: string;
  startedAt: number;
  progress: string;
  /** US dollars */
  cost: number;
}

/** Every background subagent whose report nobody took yet, oldest first */
export function backgroundSubagents(): BackgroundSubagentView[] {
  return [...subagents.values()].map((subagent) => ({
    id: subagent.id,
    name: subagent.name,
    task: subagent.task,
    state: subagent.stoppedByUser
      ? BackgroundSubagentState.Stopped
      : subagent.report === undefined
        ? BackgroundSubagentState.Running
        : BackgroundSubagentState.Reported,
    toolCallId: subagent.toolCallId,
    startedAt: subagent.startedAt,
    progress: subagent.progress,
    cost: subagent.usage.cost,
  }));
}

/** Whether a background subagent runs, or has a report nobody took yet */
export function hasBackgroundSubagents(): boolean {
  return subagents.size > 0;
}

/**
 * The run an idle main agent goes on with for a report that came: its limits
 * are those of the message whose run started the subagent. Undefined when no
 * report should start one: there is none, the user stopped the subagent, or
 * the run is past a limit, which leaves no call to read the report with. Such
 * a report waits for the next message.
 */
export function runToWake(): { budget?: AgentLoopBudget } | undefined {
  return [...subagents.values()].find(
    ({ report, stoppedByUser, budget }) =>
      report !== undefined && !stoppedByUser && !budget?.isUsedUp(),
  );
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
  if (reports.length > 0) {
    changes.emit(CHANGED);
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
 * Stops background subagents for the user: one, or all of them. Their reports
 * reach the main agent with the next message, so it knows they were stopped.
 */
export function stopSubagentsForUser(id?: string): void {
  for (const subagent of unfinished()) {
    if (id === undefined || subagent.id === id) {
      subagent.stoppedByUser = true;
      subagent.controller.abort();
    }
  }
  changes.emit(CHANGED);
}

/**
 * Stops background subagents whose conversation is gone, and drops their
 * reports: all of them, or those of some Subagent calls. Their transcripts
 * are still saved.
 */
export function dropSubagents(toolCallIds?: ReadonlySet<string>): void {
  for (const { id, toolCallId, controller } of [...subagents.values()]) {
    if (!toolCallIds || toolCallIds.has(toolCallId)) {
      subagents.delete(id);
      controller.abort();
    }
  }
  changes.emit(CHANGED);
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

/** Resolves once the subagents that run now have ended */
export async function subagentsEnded(): Promise<void> {
  await Promise.all(unfinished().map(({ ended }) => ended));
}

/**
 * Waits for every background subagent, until `signal` is aborted or the time
 * is `until` (milliseconds since the epoch). The caller decides what happens
 * to the ones that still run then.
 */
export async function waitForSubagents(
  signal: AbortSignal,
  until?: number,
): Promise<void> {
  if (signal.aborted) {
    return;
  }
  const { promise: cutShort, resolve } = Promise.withResolvers<void>();
  const stopWaiting = () => resolve();
  signal.addEventListener("abort", stopWaiting, { once: true });
  let timer: NodeJS.Timeout | undefined;
  if (until !== undefined) {
    const delay = Math.max(0, until - Date.now());
    timer = setTimeout(stopWaiting, Math.min(delay, MAX_DELAY_MS));
  }
  await Promise.race([subagentsEnded(), cutShort]);
  clearTimeout(timer);
  signal.removeEventListener("abort", stopWaiting);
}
