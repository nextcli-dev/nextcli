/**
 * Event loop turns to wait. One is enough before a key press. The rest are a
 * margin for tests that check that nothing more happens: with too few, they
 * would pass before the unwanted work has started.
 */
const SETTLE_TURNS = 20;

/**
 * Lets everything that is ready run: effects, and turns that would start.
 * Ink's `useInput` starts listening in an effect, after the frame that shows
 * its component. Until then a key still goes to the screen before it.
 */
export async function settled(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
