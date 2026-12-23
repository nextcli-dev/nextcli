import { expect, test, vi } from "vitest";

import { ToolExtras } from "../..";

import { fetchUrlContentImpl } from "./fetchUrlContent";

const DEFAULT_FETCH_URL_CHAR_LIMIT = 20000;

/** Extras whose fetch serves `pages` by URL and answers 404 to anything else */
function extrasServing(pages: Record<string, string>): ToolExtras {
  const fetch = vi.fn(async (input: string | URL) => {
    const html = pages[new URL(input).toString()];
    return html === undefined
      ? new Response("", { status: 404, statusText: "Not Found" })
      : new Response(html, { headers: { "content-type": "text/html" } });
  });
  return { fetch, ide: {} } as unknown as ToolExtras;
}

function article(text: string): string {
  return `<html><head><title>Test page</title></head><body><article><h1>Test page</h1><p>${text}</p></article></body></html>`;
}

test("fetchUrlContent returns a short page whole", async () => {
  const text = "This is a short page about fetching.";
  const result = await fetchUrlContentImpl(
    { url: "https://example.com/page" },
    extrasServing({ "https://example.com/page": article(text) }),
  );

  expect(result).toHaveLength(1);
  expect(result[0].name).toBe("Test page");
  expect(result[0].content).toContain(text);
});

test("fetchUrlContent truncates a long page and says so", async () => {
  const result = await fetchUrlContentImpl(
    { url: "https://example.com/long" },
    extrasServing({
      "https://example.com/long": article("word ".repeat(5000)),
    }),
  );

  expect(result).toHaveLength(2);
  expect(result[0].content.length).toBe(DEFAULT_FETCH_URL_CHAR_LIMIT);
  expect(result[1].name).toBe("Truncation warning");
  expect(result[1].content).toContain("https://example.com/long");
});

test("fetchUrlContent propagates an HTTP error", async () => {
  await expect(
    fetchUrlContentImpl({ url: "https://example.com/404" }, extrasServing({})),
  ).rejects.toThrow("HTTP 404 Not Found");
});
