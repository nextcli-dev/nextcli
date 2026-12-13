import type { ContextSubmenuItemWithProvider } from "core";
import { describe, expect, it } from "vitest";
import type { IIdeMessenger } from "../../../../context/IdeMessenger";
import { getContextProviderDropdownOptions } from "./getSuggestion";

function file(title: string): ContextSubmenuItemWithProvider {
  return {
    id: `file:///repo/${title}`,
    title,
    description: title,
    providerTitle: "file",
  };
}

/** The Files submenu's items callback, with each query's answer held until the test resolves it */
function filesSubmenu() {
  const answers = new Map<
    string,
    (items: ContextSubmenuItemWithProvider[]) => void
  >();
  const { items } = getContextProviderDropdownOptions(
    { current: [] },
    {
      current: (_provider, query) =>
        new Promise((resolve) => answers.set(query, resolve)),
    },
    () => {},
    () => {},
    () => {},
    { current: "file" },
    {} as IIdeMessenger,
  );
  const titles = async (pending: ReturnType<typeof items>) =>
    (await pending).map((item) => item.title);
  return { items, answers, titles };
}

describe("getContextProviderDropdownOptions", () => {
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
});
