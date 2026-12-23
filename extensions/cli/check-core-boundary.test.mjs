import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  coreTarget,
  findCoreDependencies,
  fixtureTarget,
  targetsInSource,
} from "./check-core-boundary.mjs";

const cliRoot = dirname(fileURLToPath(import.meta.url));
const file = resolve(cliRoot, "src/example.ts");

describe("check-core-boundary", () => {
  it("finds bare, relative, dynamic, re-exported and mocked core imports", () => {
    const source = `
      import { Session } from "core";
      import type { Usage } from "core/index.js";
      export type { ChatHistoryItem } from "../../../core/index.js";
      export { historyManager } from "core/util/history.js";
      const loaded = await import("core/util/chatDescriber.js");
      type Item = import("core/llm/index.js").ChatHistoryItem;
      vi.mock("core/util/paths.js");
    `;
    expect([...targetsInSource(source, file)].sort()).toEqual([
      "index",
      "llm/index.js",
      "util/chatDescriber.js",
      "util/history.js",
      "util/paths.js",
    ]);
  });

  it("counts a type-only import", () => {
    const source = `import type { ContinueErrorReason } from "core/util/errors.js";`;
    expect([...targetsInSource(source, file)]).toEqual(["util/errors.js"]);
  });

  it("leaves review globs and @opentelemetry/core alone", () => {
    const source = `
      import { context } from "@opentelemetry/core";
      const paths = ["core/**", "core/llm/index.ts"];
      applicableReviews(reviews, ["docs/rules.mdx", "core/llm/index.ts"]);
    `;
    expect(targetsInSource(source, file).size).toBe(0);
    expect(coreTarget("@opentelemetry/core", file)).toBeNull();
    expect(fixtureTarget("core/**", file)).toBeNull();
    expect(fixtureTarget("core/llm/index.ts", file)).toBeNull();
  });

  it("counts a relative fixture path into core", () => {
    const from = resolve(cliRoot, "src/util/jsdomStub.test.ts");
    expect(
      fixtureTarget("../../../../core/test/fixtures/regression/html", from),
    ).toBe("test/fixtures/regression/html");
  });

  it("finds none in the CLI and the packages it links", () => {
    const { packages, dependencies } = findCoreDependencies();
    expect(dependencies).toEqual([]);
    // reached through the CLI's file: links
    expect(packages).toEqual(
      expect.arrayContaining([
        "packages/chat-contracts",
        "packages/context",
        "packages/llm-info",
        "packages/tool-logic",
      ]),
    );
    expect(packages).not.toContain("core");
  });
});
