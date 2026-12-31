import { ToolInterruptedError } from "../tools/toolInterruptedError.js";

/** Shown under a Subagent call that waits for a slot */
export const SUBAGENT_WAITING = "Waiting for another subagent to finish";

const DEFAULT_MAX_SUBAGENTS = 4;

let maxSubagents = DEFAULT_MAX_SUBAGENTS;

/** How many subagents run at the same time; further ones wait their turn */
export function getMaxSubagents(): number {
  return maxSubagents;
}

/** Sets it from --max-subagents, or NEXTCLI_MAX_SUBAGENTS without the flag */
export function configureMaxSubagents(flag?: string): void {
  const value = flag ?? process.env.NEXTCLI_MAX_SUBAGENTS;
  if (!value) {
    maxSubagents = DEFAULT_MAX_SUBAGENTS;
    return;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    const name =
      flag === undefined ? "NEXTCLI_MAX_SUBAGENTS" : "--max-subagents";
    throw new Error(`${name} must be a whole number above 0 (got ${value})`);
  }
  maxSubagents = parsed;
}

let running = 0;
/** Gives a slot to each call that waits, first come first served */
const waiting: (() => void)[] = [];

/** Resolves when a running subagent hands over its slot */
function nextFreeSlot(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const take = () => {
      signal?.removeEventListener("abort", leave);
      resolve();
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(take), 1);
      reject(new ToolInterruptedError());
    };
    waiting.push(take);
    signal?.addEventListener("abort", leave, { once: true });
  });
}

/**
 * Runs a subagent once fewer than --max-subagents run in this process.
 * `onWait` is called when it has to wait first. When the turn is interrupted
 * meanwhile, it throws ToolInterruptedError and the subagent never starts.
 */
export async function withSubagentSlot<T>(
  run: () => Promise<T>,
  { signal, onWait }: { signal?: AbortSignal; onWait?: () => void } = {},
): Promise<T> {
  if (running < maxSubagents) {
    running++;
  } else {
    onWait?.();
    await nextFreeSlot(signal);
  }
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      running--;
    }
  }
}
