import { render } from "ink-testing-library";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as cli from "../../index.js";
import type { PermissionMode } from "../../permissions/types.js";

import { AttachStatusBar } from "./AttachStatusBar.js";

vi.mock("../../index.js", () => ({
  shouldShowExitMessage: vi.fn(() => false),
  setExitMessageCallback: vi.fn(),
}));

describe("AttachStatusBar", () => {
  afterEach(() => {
    vi.mocked(cli.shouldShowExitMessage).mockReturnValue(false);
  });

  it.each<[PermissionMode, string]>([
    ["normal", "/remote/project"],
    ["plan", "⏸ plan"],
    ["auto", "⏵⏵ auto"],
  ])("shows the exit hint after Ctrl+C in %s mode", (mode, label) => {
    const bar = (
      <AttachStatusBar
        mode={mode}
        workspaceDirectory="/remote/project"
        serveUrl="http://127.0.0.1:8000"
      />
    );
    const { lastFrame, rerender } = render(bar);
    expect(lastFrame()).toContain(label);
    expect(lastFrame()).not.toContain("ctrl+c to exit");

    vi.mocked(cli.shouldShowExitMessage).mockReturnValue(true);
    vi.mocked(cli.setExitMessageCallback).mock.lastCall![0]();
    rerender(bar);
    expect(lastFrame()).toContain("ctrl+c to exit");
  });
});
