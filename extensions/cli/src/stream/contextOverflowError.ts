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
 * didn't happen, ends the run with the provider's error.
 */
export async function retryAfterOverflow<R>(call: {
  send: () => Promise<R>;
  retryable: boolean;
  /** Compacts; whether it did */
  compact: () => Promise<boolean>;
  sendAgain: () => Promise<R>;
}): Promise<R> {
  try {
    return await call.send();
  } catch (error) {
    if (!call.retryable || !(error instanceof ContextOverflowError)) {
      throw error;
    }
    if (!(await call.compact())) {
      throw error;
    }
    return call.sendAgain();
  }
}
