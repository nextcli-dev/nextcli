import type { ContextSubmenuItemWithProvider } from "core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IIdeMessenger } from "../../../../context/IdeMessenger";
import { getContextProviderDropdownOptions } from "./getSuggestion";

/** The props of each update to the dropdown */
const dropdown = vi.hoisted(() => ({
  updated: [] as { items: { title: string }[] }[],
}));

vi.mock("@tiptap/react", () => ({
  ReactRenderer: class {
    updateProps(props: never) {
      dropdown.updated.push(props);
    }
    destroy() {}
  },
}));

function file(title: string): ContextSubmenuItemWithProvider {
  return {
    id: `file:///repo/${title}`,
    title,
    description: title,
    providerTitle: "file",
  };
}

/**
 * The Files submenu's items callback, with each query's answer held until
 * the test resolves it. An answer asked to wait for the files is keyed
 * `query (listed)`.
 */
function filesSubmenu() {
  const answers = new Map<
    string,
    (items: ContextSubmenuItemWithProvider[]) => void
  >();
  const suggestion = getContextProviderDropdownOptions(
    { current: [] },
    {
      current: (_provider, query, waitForFiles) =>
        new Promise((resolve) =>
          answers.set(waitForFiles ? `${query} (listed)` : query, resolve),
        ),
    },
    () => {},
    () => {},
    () => {},
    { current: "file" },
    {} as IIdeMessenger,
  );
  const items = (props: { query: string }) => suggestion.items(props);
  const titles = async (pending: ReturnType<typeof items>) =>
    (await pending).map((item) => item.title);
  return { items, answers, titles, render: suggestion.render };
}

const LOADING: ContextSubmenuItemWithProvider = {
  id: "loading",
  title: "Loading...",
  description: "Please wait while items are being loaded",
  providerTitle: "file",
};

const shownTitles = (props: { items: { title: string }[] } | undefined) =>
  props?.items.map((item) => item.title);

describe("getContextProviderDropdownOptions", () => {
  beforeEach(() => {
    dropdown.updated = [];
  });

  it("shows the newest query's files when an earlier query answers last", async () => {
    const { items, answers, titles } = filesSubmenu();
    const earlier = items({ query: "c" });
    const newer = items({ query: "co" });

    answers.get("co")!([file("compact.ts")]);
    answers.get("c")!([file("cn.ts")]);

    expect(await titles(newer)).toEqual(["compact.ts"]);
    expect(await titles(earlier)).toEqual(["compact.ts"]);
  });

  it("shows each query's own files when they answer in order", async () => {
    const { items, answers, titles } = filesSubmenu();
    const first = items({ query: "c" });
    answers.get("c")!([file("cn.ts")]);
    expect(await titles(first)).toEqual(["cn.ts"]);

    const second = items({ query: "co" });
    answers.get("co")!([file("compact.ts")]);
    expect(await titles(second)).toEqual(["compact.ts"]);
  });

  it("shows the files in the open dropdown once the host has listed them", async () => {
    const { items, answers, titles, render } = filesSubmenu();
    const renderer = render();
    const shown = items({ query: "co" });
    answers.get("co")!([LOADING]);
    renderer.onStart({ items: await shown, editor: {} });
    expect(await titles(shown)).toEqual(["Loading..."]);

    await vi.waitFor(() => expect(answers.has("co (listed)")).toBe(true));
    answers.get("co (listed)")!([file("compact.ts")]);
    await vi.waitFor(() =>
      expect(shownTitles(dropdown.updated.at(-1))).toEqual(["compact.ts"]),
    );
  });

  it("drops the listed files once the query has changed", async () => {
    const { items, answers, render } = filesSubmenu();
    const renderer = render();
    const first = items({ query: "c" });
    answers.get("c")!([LOADING]);
    renderer.onStart({ items: await first, editor: {} });
    await vi.waitFor(() => expect(answers.has("c (listed)")).toBe(true));

    const newer = items({ query: "cn" });
    answers.get("cn")!([LOADING]);
    renderer.onUpdate({ items: await newer, editor: {} });
    await vi.waitFor(() => expect(answers.has("cn (listed)")).toBe(true));

    // Both go through the same steps, so the earlier answer is handled first
    answers.get("c (listed)")!([file("compact.ts")]);
    answers.get("cn (listed)")!([file("cn.ts")]);
    await vi.waitFor(() =>
      expect(shownTitles(dropdown.updated.at(-1))).toEqual(["cn.ts"]),
    );
    expect(dropdown.updated.map(shownTitles)).toEqual([
      ["Loading..."],
      ["cn.ts"],
    ]);
  });
});
