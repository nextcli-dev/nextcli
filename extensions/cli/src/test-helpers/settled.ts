/**
 * Lets everything that is ready run: effects, and turns that would start.
 * Ink's `useInput` starts listening in an effect, after the frame that shows
 * its component. Until then a key still goes to the screen before it.
 */
export async function settled(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
