import { beforeEach, describe, expect, test, vi } from "vitest";

import { ServeQuestions } from "../commands/serve.questions.js";
import {
  getServiceSync,
  initializeServices,
  SERVICE_NAMES,
  serviceContainer,
  services,
} from "../services/index.js";
import type { ToolPermissionServiceState } from "../services/ToolPermissionService.js";

import { getRequestTools } from "./handleToolCalls.js";
import { turnPrefix } from "./turnPrefix.js";

describe("getRequestTools - Tool Filtering", () => {
  beforeEach(() => {
    // Clean up service container state before each test
    Object.values(SERVICE_NAMES).forEach((service) => {
      // Reset service state
      (serviceContainer as any).services.delete(service);
      (serviceContainer as any).factories.delete(service);
      (serviceContainer as any).dependencies.delete(service);
    });
  });

  test("should exclude Bash tool in plan mode after service initialization", async () => {
    // Initialize services in plan mode (simulating `cn -p`)
    await initializeServices({
      headless: false,
      toolPermissionOverrides: {
        mode: "plan",
      },
    });

    // Verify service is ready
    const serviceResult = getServiceSync<ToolPermissionServiceState>(
      SERVICE_NAMES.TOOL_PERMISSIONS,
    );
    expect(serviceResult.state).toBe("ready");
    expect(serviceResult.value?.currentMode).toBe("plan");

    // Get available tools - this should include Bash in plan mode
    const tools = await getRequestTools(false);
    const toolNames = tools.map((t) => t.function.name);

    // Bash should be allowed in plan mode
    expect(toolNames).toContain("Bash");

    // Read-only tools should still be available
    expect(toolNames).toContain("Read");
    expect(toolNames).toContain("List");
    expect(toolNames).toContain("Fetch");
    expect(toolNames).toContain("Checklist");

    // Write tools should be excluded
    expect(toolNames).not.toContain("Write");
    expect(toolNames).not.toContain("Edit");
  });

  test("should include Bash tool in normal mode", async () => {
    // Initialize services in normal mode
    await initializeServices({
      headless: false,
      toolPermissionOverrides: {
        mode: "normal",
      },
    });

    // Verify service is ready
    const serviceResult = getServiceSync<ToolPermissionServiceState>(
      SERVICE_NAMES.TOOL_PERMISSIONS,
    );
    expect(serviceResult.state).toBe("ready");
    expect(serviceResult.value?.currentMode).toBe("normal");

    // Get available tools - Bash should be available in normal mode
    const tools = await getRequestTools(false);
    const toolNames = tools.map((t) => t.function.name);

    // All tools should be available in normal mode
    expect(toolNames).toContain("Bash");
    expect(toolNames).toContain("Read");
    expect(toolNames).toContain("Write");
    expect(toolNames).toContain("MultiEdit");
  });

  test("should include all tools in auto mode", async () => {
    // Initialize services in auto mode
    await initializeServices({
      headless: false,
      toolPermissionOverrides: {
        mode: "auto",
      },
    });

    // Verify service is ready
    const serviceResult = getServiceSync<ToolPermissionServiceState>(
      SERVICE_NAMES.TOOL_PERMISSIONS,
    );
    expect(serviceResult.state).toBe("ready");
    expect(serviceResult.value?.currentMode).toBe("auto");

    // Get available tools - all tools should be available in auto mode
    const tools = await getRequestTools(false);
    const toolNames = tools.map((t) => t.function.name);

    // All tools should be available in auto mode
    expect(toolNames).toContain("Bash");
    expect(toolNames).toContain("Read");
    expect(toolNames).toContain("Write");
    expect(toolNames).toContain("MultiEdit");
  });

  test("should respect explicit exclude in normal mode", async () => {
    // Initialize services in normal mode with Read tool explicitly excluded
    await initializeServices({
      headless: false,
      toolPermissionOverrides: {
        mode: "normal",
        exclude: ["Read"],
      },
    });

    const tools = await getRequestTools(false);
    const toolNames = tools.map((t) => t.function.name);

    // Read should be excluded due to explicit exclude
    expect(toolNames).not.toContain("Read");

    // Other tools should still be available in normal mode
    expect(toolNames).toContain("Bash");
    expect(toolNames).toContain("Write");
    expect(toolNames).toContain("List");
  });

  test("plan mode should override allow flags (regression test for GitHub Actions issue)", async () => {
    // This test specifically addresses the original issue where plan mode
    // wasn't properly excluding tools despite being in plan mode
    await initializeServices({
      headless: false,
      toolPermissionOverrides: {
        mode: "plan",
        allow: ["Write", "Edit"], // These should be ignored in plan mode
      },
    });

    const tools = await getRequestTools(false);
    const toolNames = tools.map((t) => t.function.name);

    // Plan mode should still exclude write tools despite --allow flags
    // This tests that plan mode policies have absolute precedence
    expect(toolNames).not.toContain("Write");
    expect(toolNames).not.toContain("Edit");

    // Bash should be available in plan mode
    expect(toolNames).toContain("Bash");

    // Read-only tools should be available
    expect(toolNames).toContain("Read");
    expect(toolNames).toContain("List");
  });

  test("offers only the tools the injected permissions source allows", async () => {
    // The session itself allows everything, so only the injected source can
    // explain a narrower tool list
    await initializeServices({
      headless: false,
      toolPermissionOverrides: { mode: "auto" },
    });
    const sessionTools = await getRequestTools(true);
    expect(sessionTools.map((t) => t.function.name)).toContain("Bash");

    const getPermissions = vi.fn(async () => ({
      policies: [
        { tool: "Read", permission: "allow" as const },
        { tool: "*", permission: "exclude" as const },
      ],
    }));
    const tools = await getRequestTools(true, getPermissions);
    const toolNames = tools.map((t) => t.function.name);

    expect(getPermissions).toHaveBeenCalled();
    expect(toolNames).toContain("Read");
    expect(toolNames).not.toContain("Bash");
    expect(toolNames).not.toContain("Edit");
    expect(toolNames).not.toContain("Write");
  });

  test("offers AskQuestion only when someone can answer it", async () => {
    await initializeServices({
      headless: false,
      toolPermissionOverrides: { mode: "normal" },
    });
    // The terminal UI listens for questions (useChat)
    const answer = () => {};
    services.quiz.on("questionRequested", answer);
    try {
      const interactive = (await getRequestTools(false)).map(
        (t) => t.function.name,
      );
      expect(interactive).toContain("AskQuestion");
      expect(interactive).not.toContain("Exit");
    } finally {
      services.quiz.off("questionRequested", answer);
    }

    await initializeServices({ headless: true });
    const headless = (await getRequestTools(true)).map((t) => t.function.name);
    expect(headless).not.toContain("AskQuestion");
    expect(headless).toContain("Exit");
    expect(headless).toContain("Read");
  });

  test("a headless run allowing every tool still gets no AskQuestion", async () => {
    await initializeServices({
      headless: true,
      toolPermissionOverrides: { mode: "auto" },
    });
    const toolNames = (await getRequestTools(true)).map((t) => t.function.name);
    expect(toolNames).toContain("Bash");
    expect(toolNames).not.toContain("AskQuestion");
  });

  test("cn serve updates AskQuestion mid-turn only for a capable client", async () => {
    await initializeServices({ headless: true, approvalsAvailable: true });
    // Serve runs the loop as attended, so it asks for the attended tool list
    expect(services.toolPermissions.isHeadless()).toBe(false);
    const questions = new ServeQuestions();
    const prefix = turnPrefix({
      model: services.model.getState().model!,
      isHeadless: false,
    });
    const names = async () =>
      (await prefix()).tools.map((t) => t.function.name);
    const systemMessage = vi
      .spyOn(services.systemMessage, "getSystemMessage")
      .mockResolvedValue("Test");
    try {
      const bare = await names();
      expect(bare).toContain("Read");
      expect(bare).not.toContain("AskQuestion");
      questions.poll();
      expect(await names()).toContain("AskQuestion");
      const headless = await getRequestTools(true);
      expect(headless.map((t) => t.function.name)).not.toContain("AskQuestion");
      questions.dispose();
      expect(await names()).not.toContain("AskQuestion");
    } finally {
      systemMessage.mockRestore();
      questions.dispose();
    }
  });
});
