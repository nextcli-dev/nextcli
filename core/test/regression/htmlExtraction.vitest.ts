/**
 * Regression check for turning web pages into text, the step jsdom and its
 * encoding helpers sit under. It runs the @url context provider over fixed
 * pages and compares the result with golden output recorded before the
 * dependency upgrade.
 *
 * Record the golden output (only before an upgrade, or after an intended change):
 *   UPDATE_REGRESSION_FIXTURES=1 npx vitest run test/regression/htmlExtraction.vitest.ts
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { getUrlContextItems } from "../../context/providers/URLContextProvider";
import { PAGES } from "../fixtures/regression/html/pages";

vi.mock("../../util/fetchFavicon", () => ({
  fetchFavicon: async () => undefined,
}));

const GOLDEN = path.join(__dirname, "../fixtures/regression/html/golden.json");
const UPDATE = process.env.UPDATE_REGRESSION_FIXTURES === "1";

async function computeAll() {
  const out: Record<string, unknown> = {};
  for (const [name, html] of Object.entries(PAGES)) {
    const url = `https://docs.example.dev/docs/${encodeURIComponent(name)}`;
    const fetchFn = (async () =>
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as any;
    const [urlItem] = await getUrlContextItems(url, fetchFn);
    out[name] = {
      urlProvider: { name: urlItem.name, content: urlItem.content },
    };
  }
  return out;
}

describe("HTML extraction regression", () => {
  it("matches the output recorded before the dependency upgrade", async () => {
    const actual = await computeAll();
    if (UPDATE) {
      fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
      fs.writeFileSync(GOLDEN, JSON.stringify(actual, null, 2) + "\n");
      return;
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
    for (const name of Object.keys(golden)) {
      expect(actual[name], name).toEqual(golden[name]);
    }
    expect(Object.keys(actual).sort()).toEqual(Object.keys(golden).sort());
  });
});
