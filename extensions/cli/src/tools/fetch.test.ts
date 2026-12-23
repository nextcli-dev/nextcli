import type { ContextItem } from "@nextcli/chat-contracts";
import { fetchUrlContent } from "@nextcli/fetch/page";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchTool } from "./fetch.js";
import { createGuardedFetch } from "./fetchGuard.js";
import { setRunSafetyOptions } from "./runSafetyOptions.js";

vi.mock("@nextcli/fetch/page", () => ({
  fetchUrlContent: vi.fn(),
}));

const mockFetchUrlContent = vi.mocked(fetchUrlContent);

// The guard itself is tested in fetchGuard.test.ts
vi.mock("./fetchGuard.js", () => ({ createGuardedFetch: vi.fn() }));
const mockCreateGuardedFetch = vi.mocked(createGuardedFetch);
const guardedFetch = vi.fn();

describe("fetchTool", () => {
  let originalConsoleError: typeof console.error;

  beforeEach(() => {
    originalConsoleError = console.error;
    console.error = vi.fn();
    mockFetchUrlContent.mockReset();
    mockCreateGuardedFetch.mockReset();
    mockCreateGuardedFetch.mockReturnValue(guardedFetch);
    setRunSafetyOptions({});
  });

  afterEach(() => {
    console.error = originalConsoleError;
  });

  // #12701: an interrupted turn must stop the request. The guarded fetch
  // gets the turn's signal and the run's private-address setting.
  it("fetches through the guard with the turn's signal", async () => {
    const controller = new AbortController();
    const guarded = vi.fn().mockResolvedValue(new Response("ok"));
    mockCreateGuardedFetch.mockReturnValue(guarded);
    mockFetchUrlContent.mockImplementation(async (_url, fetchFn) => {
      await fetchFn("https://example.com");
      return [
        {
          name: "Example",
          description: "https://example.com",
          content: "ok",
          uri: { type: "url", value: "https://example.com" },
        },
      ];
    });

    await fetchTool.run(
      { url: "https://example.com" },
      {
        toolCallId: "call_1",
        parallelToolCallCount: 1,
        signal: controller.signal,
      },
    );

    expect(mockCreateGuardedFetch).toHaveBeenCalledWith({
      allowPrivate: false,
      signal: controller.signal,
    });
    expect(guarded).toHaveBeenCalledWith("https://example.com");
  });

  it("passes --allow-private-fetch to the guard", async () => {
    setRunSafetyOptions({ allowPrivateFetch: true });
    mockFetchUrlContent.mockResolvedValue([
      {
        name: "Local",
        description: "http://localhost:3000",
        content: "ok",
        uri: { type: "url", value: "http://localhost:3000" },
      },
    ]);

    await fetchTool.run({ url: "http://localhost:3000" });

    expect(mockCreateGuardedFetch).toHaveBeenCalledWith({
      allowPrivate: true,
      signal: undefined,
    });
  });

  it("should return clean content from successful fetch", async () => {
    const mockContextItems: ContextItem[] = [
      {
        name: "Example Page",
        description: "https://example.com",
        content:
          "# Example Page\n\nThis is some example content from a webpage.",
        uri: { type: "url", value: "https://example.com" },
      },
    ];

    mockFetchUrlContent.mockResolvedValue(mockContextItems);

    const result = await fetchTool.run({ url: "https://example.com" });

    expect(result).toBe(
      "# Example Page\n\nThis is some example content from a webpage.",
    );
    expect(mockFetchUrlContent).toHaveBeenCalledWith(
      "https://example.com",
      guardedFetch,
      expect.any(Function),
    );
  });

  it("should filter out truncation warnings from core implementation", async () => {
    const mockContextItems: ContextItem[] = [
      {
        name: "Long Page",
        description: "https://example.com",
        content: "This is the main content that was truncated.",
        uri: { type: "url", value: "https://example.com" },
      },
      {
        name: "Truncation warning",
        description: "",
        content:
          "The content from https://example.com was truncated because it exceeded the 20000 character limit.",
      },
    ];

    mockFetchUrlContent.mockResolvedValue(mockContextItems);

    const result = await fetchTool.run({ url: "https://example.com" });

    // Truncation warnings are filtered out - only the main content is returned
    expect(result).toBe("This is the main content that was truncated.");
  });

  it("should handle multiple content items", async () => {
    const mockContextItems: ContextItem[] = [
      {
        name: "Page 1",
        description: "https://example.com",
        content: "Content from page 1",
        uri: { type: "url", value: "https://example.com" },
      },
      {
        name: "Page 2",
        description: "https://example.com",
        content: "Content from page 2",
        uri: { type: "url", value: "https://example.com" },
      },
    ];

    mockFetchUrlContent.mockResolvedValue(mockContextItems);

    const result = await fetchTool.run({ url: "https://example.com" });

    expect(result).toBe("Content from page 1\n\nContent from page 2");
  });

  it("should throw error when no content items returned", async () => {
    mockFetchUrlContent.mockResolvedValue([]);

    await expect(fetchTool.run({ url: "https://example.com" })).rejects.toThrow(
      "Could not fetch content from https://example.com",
    );
  });

  it("should throw errors from page fetching", async () => {
    const error = new Error("Network error");
    mockFetchUrlContent.mockRejectedValue(error);

    await expect(fetchTool.run({ url: "https://example.com" })).rejects.toThrow(
      "Error: Network error",
    );
  });

  it("should call fetchUrlContentImpl with correct arguments", async () => {
    const mockContextItems: ContextItem[] = [
      {
        name: "Test Page",
        description: "https://example.com",
        content: "Test content",
        uri: { type: "url", value: "https://example.com" },
      },
    ];

    mockFetchUrlContent.mockResolvedValue(mockContextItems);

    await fetchTool.run({ url: "https://example.com" });

    expect(mockFetchUrlContent).toHaveBeenCalledWith(
      "https://example.com",
      guardedFetch,
      expect.any(Function),
    );
  });

  it("should have correct tool metadata", () => {
    expect(fetchTool.name).toBe("Fetch");
    expect(fetchTool.displayName).toBe("Fetch");
    expect(fetchTool.description).toBe(
      "Fetches content from a URL, converts to markdown, and handles long content with truncation",
    );
    expect(fetchTool.readonly).toBe(true);
    expect(fetchTool.isBuiltIn).toBe(true);
    expect(fetchTool.parameters).toEqual({
      type: "object",
      required: ["url"],
      properties: {
        url: {
          type: "string",
          description: "The URL to fetch content from",
        },
      },
    });
  });

  it("should provide correct preview in preprocess", async () => {
    const args = { url: "https://example.com" };
    const result = await fetchTool.preprocess?.(args);

    expect(result).toEqual({
      preview: [
        {
          type: "text",
          content: "Will fetch: https://example.com",
        },
      ],
      args,
    });
  });
});
