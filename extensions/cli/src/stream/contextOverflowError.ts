/**
 * The provider rejected a request as longer than the model's context window.
 * Typed, so checkpoint compaction can shrink and retry once; its message is
 * the one the run always reported.
 */
export class ContextOverflowError extends Error {
  constructor(cause: unknown) {
    super(`Context length exceeded: ${cause}`);
    this.name = "ContextOverflowError";
  }
}

/**
 * Sends a call; in checkpoint mode, when the provider rejects it as too long,
 * compacts once and sends it again. A second overflow, or a compaction that
 * didn't happen, ends the run with the provider's error. Escape during that
 * compaction returns `cancelled`, as Escape during a call does.
 */
export async function retryAfterOverflow<R>(call: {
  send: () => Promise<R>;
  retryable: boolean;
  /** Compacts; whether it did */
  compact: () => Promise<boolean>;
  sendAgain: () => Promise<R>;
  /** The turn's signal, which Escape aborts */
  signal: AbortSignal;
  /** What the call gives when Escape stopped the compaction */
  cancelled: R;
}): Promise<R> {
  try {
    return await call.send();
  } catch (error) {
    if (!call.retryable || !(error instanceof ContextOverflowError)) {
      throw error;
    }
    const compacted = await call.compact();
    if (call.signal.aborted) {
      return call.cancelled;
    }
    if (!compacted) {
      throw error;
    }
    return call.sendAgain();
  }
}
