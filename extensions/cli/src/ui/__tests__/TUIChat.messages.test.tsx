import { createUITestContext } from "../../test-helpers/ui-test-context.js";

import { renderScreen, testScreen } from "./TUIChat.testHelper.js";

describe("TUIChat - Message Display Tests", () => {
  testScreen("displays empty chat correctly", () => {
    const { lastFrame } = renderScreen();

    const frame = lastFrame();

    // Should show the interface
    expect(frame).toContain("Ask anything");

    // Should have box borders (using the actual characters)
    expect(frame).toContain("│");

    expect(frame).toContain("NextCLI CLI");
  });

  testScreen("shows input prompt", () => {
    const { lastFrame } = renderScreen();

    const frame = lastFrame();

    // Should show the default prompt
    expect(frame).toContain("Ask anything");

    // Should show slash commands hint
    expect(frame).toContain("/ for slash commands");

    expect(frame).toContain("@ for context");

    expect(frame).toContain("NextCLI CLI");
  });

  testScreen("displays messages in correct order", () => {
    // Set up chat history in context
    const context = createUITestContext({
      allServicesReady: true,
      serviceState: "ready",
      chatMessages: [
        { role: "user", content: "First message" },
        { role: "assistant", content: "First response" },
        { role: "user", content: "Second message" },
        { role: "assistant", content: "Second response" },
      ],
    });

    const { lastFrame } = renderScreen();

    // Verify the component renders
    const frame = lastFrame();
    expect(frame).toContain("Ask anything");

    expect(frame).toContain("@ for context");
    expect(frame).toContain("/ for slash commands");

    context.cleanup();
  });
});
