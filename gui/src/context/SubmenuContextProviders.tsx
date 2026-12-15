import {
  ContextProviderDescription,
  ContextProviderName,
  ContextSubmenuItemWithProvider,
} from "core";
import { rankFileSearchResults } from "core/util/fileSearchRanking";
import MiniSearch from "minisearch";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useWebviewListener } from "../hooks/useWebviewListener";
import { useAppSelector } from "../redux/hooks";
import { selectSubmenuContextProviders } from "../redux/selectors";
import { IdeMessengerContext } from "./IdeMessenger";
import { createSubmenuMiniSearch, MINISEARCH_OPTIONS } from "./submenuSearch";

const MAX_LENGTH = 70;

interface SubtextContextProvidersContextType {
  /** With `waitForFiles`, the host answers once it has listed the files */
  getSubmenuContextItems: (
    providerTitle: string | undefined,
    query: string,
    waitForFiles?: boolean,
  ) => Promise<ContextSubmenuItemWithProvider[]>;
}

const initialContextProviders: SubtextContextProvidersContextType = {
  getSubmenuContextItems: async () => [],
};

const SubmenuContextProvidersContext =
  createContext<SubtextContextProvidersContextType>(initialContextProviders);

export const SubmenuContextProvidersProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const ideMessenger = useContext(IdeMessengerContext);
  const submenuContextProviders = useAppSelector(selectSubmenuContextProviders);
  const hasFileProvider = submenuContextProviders.some(
    (provider) => provider.title === "file",
  );
  const lastProviders = useRef(submenuContextProviders);
  const disableIndexing = useAppSelector(
    (store) => store.config.config.disableIndexing,
  );

  const [minisearches, setMinisearches] = useState<{
    [id: string]: MiniSearch<ContextSubmenuItemWithProvider>;
  }>({});
  const [fallbackResults, setFallbackResults] = useState<{
    [id: string]: ContextSubmenuItemWithProvider[];
  }>({});

  // Open files rank first among equally good file matches
  const openFileUris = useRef<string[]>([]);
  useEffect(() => {
    let isMounted = true;
    const refreshOpenFiles = async () => {
      const uris = await ideMessenger.ide.getOpenFiles();
      if (isMounted) {
        openFileUris.current = uris;
      }
    };

    const interval = setInterval(refreshOpenFiles, 2000);

    void refreshOpenFiles(); // Initial call

    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, [ideMessenger]);

  const providersLoading = useRef(new Set<ContextProviderName>()).current;
  const abortControllers = useRef(
    new Map<ContextProviderName, AbortController>(),
  ).current;

  const getSubmenuContextItems = useCallback(
    async (
      providerTitle: string | undefined,
      query: string,
      waitForFiles = false,
    ): Promise<ContextSubmenuItemWithProvider[]> => {
      try {
        // 1. Files are searched on the host, the other providers with minisearch
        let searchResults: (ContextSubmenuItemWithProvider & {
          score: number;
        })[] = [];
        let filesIndexing = false;
        if (
          hasFileProvider &&
          (providerTitle === undefined || providerTitle === "file")
        ) {
          const files = await ideMessenger.request("context/searchFiles", {
            query,
            limit: MAX_LENGTH,
            waitForFiles,
          });
          if (files.status === "success") {
            filesIndexing = files.content.indexing;
            searchResults = files.content.items.map((item) => ({
              ...item,
              providerTitle: "file",
              score: 0,
            }));
          } else {
            console.error("Error searching files:", files.error);
          }
        }

        if (providerTitle === undefined) {
          // Include results from all providers
          const providerResults = Object.keys(minisearches).flatMap(
            (providerTitle) =>
              minisearches[providerTitle]
                .search(query, MINISEARCH_OPTIONS)
                .map((result) => {
                  return {
                    ...result,
                    providerTitle,
                    title: result.title,
                    description: result.description,
                  };
                }),
          );
          searchResults.push(...providerResults);
        } else {
          // Only include results from the specified provider
          if (minisearches[providerTitle]) {
            searchResults = minisearches[providerTitle]
              .search(query, MINISEARCH_OPTIONS)
              .map((result) => {
                return {
                  ...result,
                  providerTitle,
                  title: result.title,
                  description: result.description,
                };
              });
          }
        }

        // 2. Rank file results by how well the name matches. Alone, they
        // keep the order the host ranked them in
        if (
          !providerTitle &&
          searchResults.some((r) => r.providerTitle === "file")
        ) {
          searchResults = rankFileSearchResults(
            searchResults,
            query,
            new Set(openFileUris.current),
          );
        } else if (providerTitle !== "file") {
          // Default sorting for non-file providers
          searchResults.sort((a, b) => b.score - a.score);
        }

        // 3. Add fallback results if no search results. The host's answer for
        // files stands, even when it's empty
        if (searchResults.length === 0) {
          const fallbackItems = (
            providerTitle && providerTitle !== "file"
              ? (fallbackResults[providerTitle] ?? [])
              : []
          )
            .slice(0, MAX_LENGTH)
            .map((result) => {
              return {
                ...result,
                providerTitle: providerTitle || "unknown",
              };
            });

          if (fallbackItems.length === 0) {
            const loadingFiller = [
              {
                id: "loading",
                title: "Loading...",
                description: "Please wait while items are being loaded",
                providerTitle: providerTitle || "unknown",
              },
            ];

            // If getting for all providers
            if (!providerTitle) {
              // then show loading if ANY loading
              if (providersLoading.size > 0 || filesIndexing) {
                return loadingFiller;
              }
            } else {
              // Otherwise just check if the provider is loading
              if (providersLoading.has(providerTitle) || filesIndexing) {
                return loadingFiller;
              }
            }
          }

          return fallbackItems;
        }
        const limitedResults = searchResults
          .slice(0, MAX_LENGTH)
          .map((result) => {
            return {
              id: result.id,
              title: result.title,
              description: result.description,
              providerTitle: result.providerTitle,
            };
          });
        return limitedResults;
      } catch (error) {
        console.error("Error in getSubmenuContextItems:", error);
        return [];
      }
    },
    [fallbackResults, minisearches, hasFileProvider, ideMessenger],
  );

  const loadSubmenuItems = useCallback(
    async (providers: "dependsOnIndexing" | "all" | ContextProviderName[]) => {
      await Promise.allSettled(
        submenuContextProviders.map(
          async (description: ContextProviderDescription) => {
            const controller = new AbortController();
            try {
              const refreshProvider =
                providers === "all"
                  ? true
                  : providers === "dependsOnIndexing"
                    ? description.dependsOnIndexing &&
                      description.dependsOnIndexing?.length > 0
                    : providers.includes(description.title);

              // Files are searched on the host as the user types
              if (!refreshProvider || description.title === "file") {
                if (providers === "dependsOnIndexing") {
                  console.debug(
                    `Skipping ${description.title} provider due to disabled indexing`,
                  );
                }
                return;
              }

              // Submenu loading requests cancel existing requests
              abortControllers.get(description.title)?.abort();
              abortControllers.set(description.title, controller);
              providersLoading.add(description.title);

              const result = await ideMessenger.request(
                "context/loadSubmenuItems",
                {
                  title: description.title,
                },
              );

              // IMPORTANT - the controller only prevents invalid loading state
              // But does not cancel using data from the request
              // Could uncomment this to truly cancel the request
              // if (controller.signal.aborted) {
              //   return console.debug(
              //     `${description.title} provider loading aborted`,
              //   );
              // }

              if (result.status === "error") {
                throw new Error(result.error);
              }
              const submenuItems = result.content;
              const providerTitle = description.title;
              const renderInlineAs = description.renderInlineAs;

              const itemsWithProvider = submenuItems.map((item) => ({
                ...item,
                providerTitle,
                renderInlineAs,
              }));

              const minisearch = createSubmenuMiniSearch(
                submenuItems.map((item) => ({ ...item, providerTitle })),
              );

              setMinisearches((prev) => ({
                ...prev,
                [providerTitle]: minisearch,
              }));

              setFallbackResults((prev) => ({
                ...prev,
                [providerTitle]: itemsWithProvider,
              }));
            } catch (error) {
              console.error(
                `Error loading items for ${description.title}:`,
                error,
              );
              console.error(
                "Error details:",
                JSON.stringify(error, Object.getOwnPropertyNames(error)),
              );
            } finally {
              if (!controller.signal.aborted) {
                providersLoading.delete(description.title);
              }
            }
          },
        ),
      );
    },
    [
      submenuContextProviders,
      disableIndexing,
      providersLoading,
      abortControllers,
    ],
  );

  useWebviewListener(
    "refreshSubmenuItems",
    async (data) => {
      void loadSubmenuItems(data.providers);
    },
    [loadSubmenuItems],
  );

  // Reload all submenu items on the initial config load
  useEffect(() => {
    if (!submenuContextProviders.length) {
      return;
    }
    // Refresh submenu items when new titles detected
    const newTitles = submenuContextProviders
      .filter(
        (provider) =>
          !lastProviders.current.find((p) => p.title === provider.title),
      )
      .map((provider) => provider.title);
    if (newTitles.length > 0) {
      void loadSubmenuItems(newTitles);
    }
    lastProviders.current = submenuContextProviders;
  }, [loadSubmenuItems, submenuContextProviders]);

  return (
    <SubmenuContextProvidersContext.Provider
      value={{
        getSubmenuContextItems,
      }}
    >
      {children}
    </SubmenuContextProvidersContext.Provider>
  );
};

export const useSubmenuContextProviders = () =>
  useContext(SubmenuContextProvidersContext);
