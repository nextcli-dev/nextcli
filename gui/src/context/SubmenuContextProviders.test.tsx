import type { ContextProviderDescription, ContextSubmenuItem } from "core";
import { act, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { updateConfig } from "../redux/slices/configSlice";
import { renderWithProviders } from "../util/test/render";
import { MockIdeMessenger } from "./MockIdeMessenger";
import {
  SubmenuContextProvidersProvider,
  useSubmenuContextProviders,
} from "./SubmenuContextProviders";

const FILES: ContextProviderDescription = {
  title: "file",
  displayTitle: "Files",
  description: "Type to search",
  type: "submenu",
};
const FOLDERS: ContextProviderDescription = {
  title: "folder",
  displayTitle: "Folder",
  description: "Type to search",
  type: "submenu",
};

const OVERVIEW: ContextSubmenuItem = {
  id: "file:///repo/docs/overview.md",
  title: "overview.md",
  description: "docs/overview.md",
};

async function setup(
  providers: ContextProviderDescription[],
  files: { items: ContextSubmenuItem[]; indexing: boolean },
  openFiles: string[] = [],
) {
  const ideMessenger = new MockIdeMessenger();
  ideMessenger.responses.getOpenFiles = openFiles;
  ideMessenger.responses.getWorkspaceDirs = ["file:///repo"];
  ideMessenger.responseHandlers["context/searchFiles"] = async () => files;
  ideMessenger.responseHandlers["context/loadSubmenuItems"] = async ({
    title,
  }) =>
    title === "folder"
      ? [
          {
            id: "file:///repo/docs-archive",
            title: "docs-archive",
            description: "docs-archive",
          },
        ]
      : [];
  const request = vi.spyOn(ideMessenger, "request");

  let api!: ReturnType<typeof useSubmenuContextProviders>;
  function Probe() {
    api = useSubmenuContextProviders();
    return null;
  }
  const { store } = await renderWithProviders(
    <SubmenuContextProvidersProvider>
      <Probe />
    </SubmenuContextProvidersProvider>,
    { mockIdeMessenger: ideMessenger },
  );
  await act(async () => {
    store.dispatch(
      updateConfig({
        ...store.getState().config.config,
        contextProviders: providers,
      }),
    );
  });
  // The open files are read on mount
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith("getOpenFiles", undefined),
  );
  await act(async () => {});
  return {
    request,
    search: (
      provider: string | undefined,
      query: string,
      waitForFiles?: boolean,
    ) => api.getSubmenuContextItems(provider, query, waitForFiles),
  };
}

describe("SubmenuContextProvidersProvider file search", () => {
  it("asks the host for files in the Files submenu and never preloads them", async () => {
    const { request, search } = await setup([FILES], {
      items: [OVERVIEW],
      indexing: false,
    });

    expect(await search("file", "over")).toEqual([
      { ...OVERVIEW, providerTitle: "file" },
    ]);
    expect(request).toHaveBeenCalledWith("context/searchFiles", {
      query: "over",
      limit: 70,
      waitForFiles: false,
    });
    expect(request).not.toHaveBeenCalledWith("context/loadSubmenuItems", {
      title: "file",
    });
  });

  it("ranks the host's files with the other providers' items across providers", async () => {
    const docs = {
      id: "file:///repo/docs.md",
      title: "docs.md",
      description: "docs.md",
    };
    const { search } = await setup([FILES, FOLDERS], {
      items: [docs],
      indexing: false,
    });

    // By name: docs.md is the query plus an extension, docs-archive only
    // starts with it. By minisearch score alone the folder would come first
    await waitFor(async () =>
      expect((await search(undefined, "docs")).map((i) => i.title)).toEqual([
        "docs.md",
        "docs-archive",
      ]),
    );
  });

  it("shows no files, not the open ones, when nothing matches", async () => {
    const { search } = await setup([FILES], { items: [], indexing: false }, [
      "file:///repo/.env",
    ]);

    expect(await search("file", "zzz")).toEqual([]);
  });

  it("shows the loading row while the host lists the files, even with files open", async () => {
    const { search } = await setup([FILES], { items: [], indexing: true }, [
      "file:///repo/.env",
    ]);

    expect((await search("file", "over")).map((i) => i.id)).toEqual([
      "loading",
    ]);
  });

  it("asks the host to answer once it has listed the files", async () => {
    const { request, search } = await setup([FILES], {
      items: [OVERVIEW],
      indexing: false,
    });

    await search("file", "over", true);
    expect(request).toHaveBeenCalledWith("context/searchFiles", {
      query: "over",
      limit: 70,
      waitForFiles: true,
    });
  });

  it("doesn't ask the host for files without the Files provider", async () => {
    const { request, search } = await setup([FOLDERS], {
      items: [OVERVIEW],
      indexing: false,
    });

    await waitFor(async () =>
      expect((await search(undefined, "docs")).map((i) => i.title)).toEqual([
        "docs-archive",
      ]),
    );
    expect(request).not.toHaveBeenCalledWith(
      "context/searchFiles",
      expect.anything(),
    );
  });
});
