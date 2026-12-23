import {
  getUrlContextItems as readUrl,
  type PageFetch,
  type ParseHtml,
} from "@nextcli/fetch/page";
import { JSDOM } from "jsdom";

import { BaseContextProvider } from "../";
import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  FetchFunction,
} from "../../index.js";

const parseHtml: ParseHtml = (html) => new JSDOM(html).window.document;

class URLContextProvider extends BaseContextProvider {
  static description: ContextProviderDescription = {
    title: "url",
    displayTitle: "URL",
    description: "Reference a webpage at a given URL",
    type: "query",
  };

  async getContextItems(
    query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    return await getUrlContextItems(query, extras.fetch);
  }
}

export default URLContextProvider;

export async function getUrlContextItems(
  query: string,
  fetchFn: FetchFunction,
): Promise<ContextItem[]> {
  return (await readUrl(
    query,
    fetchFn as PageFetch,
    parseHtml,
  )) as ContextItem[];
}
