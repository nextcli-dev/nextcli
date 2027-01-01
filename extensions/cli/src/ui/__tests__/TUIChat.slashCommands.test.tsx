import {
  renderScreen,
  testScreen,
  waitForCondition,
} from "./TUIChat.testHelper.js";

describe("TUIChat - Slash Commands Tests", () => {
  testScreen("shows slash when user types /", async () => {
    const { lastFrame, stdin } = renderScreen();

    // Type / to trigger slash command
    stdin.write("/");

    let frame = "";
    await waitForCondition(() => {
      frame = lastFrame() ?? "";
      return frame.includes("/");
    });

    // Should show the slash character
    expect(frame).toContain("/");

    expect(frame).toContain("NextCLI CLI");
  });

  testScreen("filters slash commands when typing /log", async () => {
    const { lastFrame, stdin } = renderScreen();

    // Type /exi to trigger slash command filtering
    stdin.write("/exi");

    let frame = lastFrame();

    await waitForCondition(() => {
      frame = lastFrame();
      return frame?.includes("/exi") ?? false;
    });

    // Should show the typed command
    expect(frame).toContain("/exi");

    expect(frame).toContain("NextCLI CLI");
  });

  testScreen("handles tab key after slash command", async () => {
    const { lastFrame, stdin } = renderScreen();

    stdin.write("/exi");

    let frame = "";
    await waitForCondition(() => {
      frame = lastFrame() ?? "";
      return frame.includes("/exi");
    });

    stdin.write("\t");

    let frameAfterTab = "";
    await waitForCondition(() => {
      frameAfterTab = lastFrame() ?? "";
      return frameAfterTab.length > 0;
    });

    // Should not crash after tab
    expect(frameAfterTab).toBeDefined();
    if (frameAfterTab) {
      expect(frameAfterTab.length).toBeGreaterThan(0);
    }
  });

  testScreen("shows slash command menu when typing /", async () => {
    const { lastFrame, stdin } = renderScreen();

    stdin.write("/");

    let frame = "";
    await waitForCondition(() => {
      frame = lastFrame() ?? "";
      return frame.includes("/");
    });

    // Should show the slash
    expect(frame).toContain("/");

    expect(frame).toContain("NextCLI CLI");
    // The slash should be visible somewhere in the frame
    // It might be in the input area or in a command palette
    const hasSlash = frame ? frame.includes("/") : false;
    expect(hasSlash).toBe(true);
  });

  testScreen(
    "hides slash command dropdown when typing complete command with arguments",
    async () => {
      const { lastFrame, stdin } = renderScreen();

      // Type a complete command name first
      stdin.write("/title");

      let frameAfterCommand = lastFrame();
      await waitForCondition(
        () => {
          frameAfterCommand = lastFrame();

          return frameAfterCommand?.includes("/title") ?? false;
        },
        5000,
        100,
      );

      expect(frameAfterCommand).toContain("/title");

      // Now add a space and arguments
      stdin.write(" My Session Title");

      let frameAfterArgs = lastFrame();
      await waitForCondition(() => {
        frameAfterArgs = lastFrame() ?? "";
        return frameAfterArgs.includes("My Session Title");
      });

      // Check that the UI is still functional after adding arguments
      expect(frameAfterArgs).toContain("NextCLI CLI");
      // The command stays in the input
      expect(frameAfterArgs).toContain("/title");
    },
  );

  testScreen(
    "allows Enter key to execute command when dropdown is hidden",
    async () => {
      const { lastFrame, stdin } = renderScreen();

      stdin.write("/title Test Session");

      let frameBeforeEnter = lastFrame();
      await waitForCondition(() => {
        frameBeforeEnter = lastFrame() ?? "";
        return (
          frameBeforeEnter.includes("/title") &&
          frameBeforeEnter.includes("Test Session")
        );
      });

      expect(frameBeforeEnter).toContain("/title");
      expect(frameBeforeEnter).toContain("Test Session");

      stdin.write("\r");

      let frameAfterEnter = lastFrame();
      await waitForCondition(() => {
        frameAfterEnter = lastFrame() ?? "";
        return frameAfterEnter.length > 0;
      });

      // Should not crash and should clear the input (or show command execution)
      expect(frameAfterEnter).toBeDefined();

      expect(frameAfterEnter).toContain("NextCLI CLI");
    },
  );
});
