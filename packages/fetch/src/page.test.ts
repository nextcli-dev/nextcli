import { describe, expect, it } from "vitest";

import { fetchUrlContent, type ParseHtml } from "./page.js";

const unusedParser = (() => {
  throw new Error("parser should not run");
}) as ParseHtml;

describe("fetchUrlContent", () => {
  it("stops when a redirect leaves the URL's origin", async () => {
    const fetchFn = async () => ({
      ok: false,
      status: 302,
      statusText: "Found",
      headers: { get: () => "https://other.example/landed" },
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
    });

    const [item] = await fetchUrlContent(
      "https://docs.example/start",
      fetchFn,
      unusedParser,
    );

    expect(item?.name).toBe("Redirect to another site");
    expect(item?.content).toContain("https://other.example/landed");
  });

  it("follows a redirect that stays on the same origin", async () => {
    const seen: string[] = [];
    const fetchFn = async (input: string | URL) => {
      const href = String(input);
      seen.push(href);
      if (href.endsWith("/start")) {
        return {
          ok: false,
          status: 302,
          statusText: "Found",
          headers: { get: () => "/done" },
          text: async () => "",
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => "text/html" },
        text: async () => "<p>Hi</p>",
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    let parses = 0;
    const parseHtml: ParseHtml = () => {
      parses += 1;
      if (parses > 1) {
        throw new Error("parsed the page");
      }
      return { querySelectorAll: () => [] } as unknown as ReturnType<ParseHtml>;
    };

    await expect(
      fetchUrlContent("https://docs.example/start", fetchFn, parseHtml),
    ).rejects.toThrow(/parsed the page/);
    expect(seen.some((href) => href.endsWith("/done"))).toBe(true);
  });
});
