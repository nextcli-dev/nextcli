import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { JSDOM as StubJSDOM } from "../../stubs/jsdom.js";

// The CLI bundle aliases "jsdom" to stubs/jsdom.js (build.mjs). Point core's
// import at the stub the same way, so these tests read pages as cn does.
vi.mock(
  "../../../../core/node_modules/jsdom/lib/api.js",
  async () => import("../../stubs/jsdom.js"),
);

// Core's HTML regression pages and the text jsdom made of them. Test
// fixtures aren't in core's build, so they're loaded by path.
const FIXTURES = "../../../../core/test/fixtures/regression/html";
const GOLDEN = path.resolve(__dirname, FIXTURES, "golden.json");
const pagesModule = `${FIXTURES}/pages.js`;
const { PAGES } = (await import(pagesModule)) as {
  PAGES: Record<string, string>;
};

const { getUrlContextItems } = await import(
  "core/context/providers/URLContextProvider.js"
);
const { findFaviconPath } = await import("core/util/fetchFavicon.js");

/** A fetch that answers every request with this HTML */
const serve = (html: string) =>
  (async () =>
    new Response(html, {
      status: 200,
      headers: { "content-type": "text/html" },
    })) as any;

describe("the CLI's jsdom stub", () => {
  it("is what core imports in these tests", async () => {
    const coreJsdom = "../../../../core/node_modules/jsdom/lib/api.js";
    const { JSDOM } = (await import(coreJsdom)) as { JSDOM: unknown };
    expect(JSDOM).toBe(StubJSDOM);
  });

  it("turns the regression pages into the same text as jsdom", async () => {
    const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
    // htmlparser2 doesn't reopen an <i> closed early by a misnested </b>, as
    // the HTML parser does: the text is the same, without that emphasis
    const parserDifference: Record<string, (content: string) => string> = {
      "malformed html": (content) => content.replace("_italic?_", "italic?"),
    };
    for (const [name, html] of Object.entries(PAGES)) {
      const url = `https://docs.example.dev/docs/${encodeURIComponent(name)}`;
      // The favicon lookup fetches the same page and finds no icon in it
      const [item] = await getUrlContextItems(url, serve(html));
      const expected = golden[name].urlProvider;
      const adjust = parserDifference[name] ?? ((content: string) => content);
      expect({ name: item.name, content: item.content }, name).toEqual({
        name: expected.name,
        content: adjust(expected.content),
      });
    }
  });

  it("reads a page that leaves out <head> and <body>, as minified pages do", async () => {
    const paragraph = `<p>${"The index stays local, and each chunk is embedded once. ".repeat(6)}</p>`;
    const html = `<!doctype html><title>Minified</title><link rel=icon href=/i.ico><nav>Menu</nav><article><h2>Guide</h2>${paragraph}${paragraph}</article>`;

    const [item] = await getUrlContextItems(
      "https://docs.example.dev/guide",
      serve(html),
    );

    expect(item.name).toBe("Minified");
    expect(item.content).toContain("## Guide");
    expect(item.content).toContain("embedded once");
    expect(item.content).not.toContain("Menu");
  });

  it("finds the favicon link", async () => {
    const html = `<head><link rel="shortcut icon" href="/static/icon.png"></head><p>x</p>`;
    expect(
      await findFaviconPath(new URL("https://docs.example.dev/a"), serve(html)),
    ).toBe("https://docs.example.dev/static/icon.png");
  });

  it("builds <html>, <head> and <body> for a fragment or nothing", () => {
    for (const html of ["", "<p>hi</p>", "text only"]) {
      const { document } = new StubJSDOM(html).window;
      expect(document.documentElement.tagName, html).toBe("HTML");
      expect(document.head, html).toBeTruthy();
      expect(document.body.textContent, html).toBe(
        html.replace(/<[^>]+>/g, ""),
      );
    }
  });
});
