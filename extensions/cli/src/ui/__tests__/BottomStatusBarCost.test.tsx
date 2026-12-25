import { render } from "ink-testing-library";
import React from "react";
import { describe, expect, it, vi } from "vitest";

import {
  BottomStatusBar,
  BottomStatusBarProps,
} from "../components/BottomStatusBar.js";

vi.mock("../../index.js", () => ({
  shouldShowExitMessage: vi.fn(() => false),
  setExitMessageCallback: vi.fn(),
}));

vi.mock("../../util/git.js", () => ({
  isGitRepo: vi.fn(() => false),
  getGitRemoteUrl: vi.fn(() => null),
  getGitBranch: vi.fn(() => null),
}));

describe("BottomStatusBar cost", () => {
  const props: BottomStatusBarProps = {
    currentMode: "normal" as const,
    isRemoteMode: false,
    services: { model: { model: null } },
    navState: { currentScreen: "chat" },
    navigateTo: vi.fn(),
    closeCurrentScreen: vi.fn(),
    isVerboseMode: true,
    totalCost: 0.5,
  };

  // Outside a git repository the bar shows the working directory
  it("shows what the session's subagents spent of the cost", () => {
    const { lastFrame } = render(
      <BottomStatusBar {...props} remoteUrl="/a/b" subagentCost={0.2} />,
    );

    expect(lastFrame()).toContain("Cost: $0.5000 (subagents $0.2000)");
  });

  // As on the macOS runner, whose working directory takes half the row: the
  // cost line wrapped
  it("keeps the cost on one line when the row is full", () => {
    const { lastFrame } = render(
      <BottomStatusBar
        {...props}
        remoteUrl="/Users/runner/work/nextcli/nextcli/extensions/cli"
        subagentCost={0.2}
      />,
    );

    expect(lastFrame()).toContain("Cost: $0.5000 (subagents $0.2000)");
  });

  it("shows the cost alone when no subagent ran", () => {
    const { lastFrame } = render(
      <BottomStatusBar {...props} remoteUrl="/a/b" subagentCost={0} />,
    );

    expect(lastFrame()).toContain("Cost: $0.5000");
    expect(lastFrame()).not.toContain("subagents");
  });
});
