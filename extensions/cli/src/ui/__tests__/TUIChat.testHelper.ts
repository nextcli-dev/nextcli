import { render } from "ink-testing-library";
import React from "react";

import { createUITestContext } from "../../test-helpers/ui-test-context.js";
import { escapeEvents } from "../../util/cli.js";
import { AppRoot } from "../AppRoot.js";

/** A test of the whole screen, whose services are mocked and ready */
export function testScreen(
  name: string,
  testFn: () => void | Promise<void>,
): void {
  it(name, async () => {
    const context = createUITestContext({
      allServicesReady: true,
      serviceState: "ready",
    });
    try {
      await testFn();
    } finally {
      context.cleanup();
    }
  });
}

export const renderScreen = (): ReturnType<typeof render> =>
  render(React.createElement(AppRoot));

/**
 * Helper to wait for next render cycle to complete
 * Use this after stdin.write() to ensure at least one render has occurred
 * This prevents flaky tests caused by calling lastFrame() before React renders
 */
export async function waitForNextRender(): Promise<void> {
  // Wait for multiple ticks to ensure render completes
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  // Add a delay to allow Ink terminal UI to render
  // CI environments are slower, so we need a longer delay
  await new Promise((resolve) => setTimeout(resolve, 500));
}

/**
 * Helper to wait for a condition to be true
 * similar to `waitFor` in testing libraries
 */
// The default leaves room for slow CI runners (macOS runners have taken over
// 2 s to render typed input); it returns as soon as the condition holds
export async function waitForCondition(
  conditionFn: () => boolean,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<void> {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    if (conditionFn()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Presses Esc and waits until the input box has handled it. Ink holds a lone
 * ESC for a moment to tell it from the start of a key sequence, so two writes
 * in the same tick would arrive as one key, unlike two real key presses.
 */
export async function pressEscape(stdin: {
  write: (data: string) => void;
}): Promise<void> {
  const handled = new Promise<void>((resolve) =>
    escapeEvents.once("user-escape", () => resolve()),
  );
  stdin.write("\u001b");
  await handled;
}
