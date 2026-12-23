import { Readability } from "@mozilla/readability";
import { NodeHtmlMarkdown } from "node-html-markdown";

const DEFAULT_FETCH_URL_CHAR_LIMIT = 20000;
const MAX_REDIRECTS = 10;

/** A request or redirect to an origin other than the one the call named. */
export class LeftOriginError extends Error {
  constructor(readonly target: string) {
    super(`Request to ${target} leaves the URL's origin`);
  }
}

/** The response fields page reading uses. Hosts pass their own fetch. */
export interface PageResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type PageFetch = (
  input: string | URL,
  init?: { redirect?: "error" | "follow" | "manual"; signal?: AbortSignal },
) => Promise<PageResponse>;

/** Turns HTML into the document Readability and the favicon lookup read. */
export type ParseHtml = (
  html: string,
) => ConstructorParameters<typeof Readability>[0];

export interface PageItem {
  icon?: string;
  description: string;
  content: string;
  name: string;
  uri?: { type: string; value: string };
}

/**
 * A fetch that stays on one origin (scheme, host and port): it follows
 * redirects within it and refuses any request or redirect elsewhere. The
 * permission check saw only the URL the model named, so the page, its
 * redirects and the favicon lookup all stay on that URL's origin.
 */
export function sameOriginFetch(fetchFn: PageFetch, origin: string): PageFetch {
  return async (input, init) => {
    let url = new URL(input);
    for (let redirects = 0; ; redirects++) {
      if (url.origin !== origin) {
        throw new LeftOriginError(url.toString());
      }
      const response = await fetchFn(url, { ...init, redirect: "manual" });
      const location: string | null =
        response.status >= 300 && response.status < 400
          ? response.headers.get("location")
          : null;
      if (!location) {
        return response;
      }
      if (redirects === MAX_REDIRECTS) {
        throw new Error(`Too many redirects from ${input}`);
      }
      url = new URL(location, url);
    }
  };
}

export async function findFaviconPath(
  url: URL,
  fetchFn: PageFetch,
  parseHtml: ParseHtml,
): Promise<string | undefined> {
  const baseUrl = url.origin;

  try {
    const response = await fetchFn(baseUrl);
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const html = await response.text();
    const document = parseHtml(html);

    const linkTags = document.querySelectorAll('link[rel*="icon"]');

    for (let i = 0; i < linkTags.length; i++) {
      const href = linkTags[i]?.getAttribute("href");
      if (href) {
        return new URL(href, baseUrl).toString();
      }
    }
  } catch (error) {
    console.debug(`Failed to fetch favicon for ${baseUrl}: ${error}`);
  }

  console.debug(`Failed to find favicon for ${baseUrl}`);
  return undefined;
}

export async function getFaviconBase64(
  faviconUrl: string,
  fetchFn: PageFetch,
): Promise<string | undefined> {
  try {
    const response = await fetchFn(faviconUrl);

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const base64 = btoa(
      new Uint8Array(arrayBuffer).reduce(
        (data, byte) => data + String.fromCharCode(byte),
        "",
      ),
    );
    const mimeType = response.headers.get("content-type") || "image/x-icon";

    return `data:${mimeType};base64,${base64}`;
  } catch (error) {
    console.debug(`Failed to fetch favicon from ${faviconUrl}: ${error}`);
    return undefined;
  }
}

/**
 * The site's favicon as a data URL. `fetchFn` makes the requests, so a caller
 * that restricts where fetches may go covers these too.
 */
export async function fetchFavicon(
  url: URL,
  fetchFn: PageFetch,
  parseHtml: ParseHtml,
): Promise<string | undefined> {
  const faviconPath = await findFaviconPath(url, fetchFn, parseHtml);
  if (faviconPath) {
    return getFaviconBase64(faviconPath, fetchFn);
  }
  return undefined;
}

export async function getUrlContextItems(
  query: string,
  fetchFn: PageFetch,
  parseHtml: ParseHtml,
): Promise<PageItem[]> {
  const url = new URL(query);
  const icon = await fetchFavicon(url, fetchFn, parseHtml);
  const resp = await fetchFn(url);

  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
  }

  const html = await resp.text();
  const document = parseHtml(html);
  const reader = new Readability(document);
  const article = reader.parse();
  const content = article?.content || "";
  const markdown = NodeHtmlMarkdown.translate(
    content,
    {},
    undefined,
    undefined,
  );
  const title = article?.title || url.pathname;

  return [
    {
      icon,
      description: url.toString(),
      content: markdown,
      name: title,
      uri: {
        type: "url",
        value: url.toString(),
      },
    },
  ];
}

/** Fetches one page, staying on its origin, and truncates long text. */
export async function fetchUrlContent(
  url: string,
  fetchFn: PageFetch,
  parseHtml: ParseHtml,
  charLimit = DEFAULT_FETCH_URL_CHAR_LIMIT,
): Promise<PageItem[]> {
  let contextItems: PageItem[];
  try {
    contextItems = await getUrlContextItems(
      url,
      sameOriginFetch(fetchFn, new URL(url).origin),
      parseHtml,
    );
  } catch (error) {
    if (error instanceof LeftOriginError) {
      return [
        {
          name: "Redirect to another site",
          description: url,
          content: `${url} redirects to ${error.target}, which is on another site, so it wasn't followed. To read it, fetch ${error.target}; that request is checked on its own.`,
        },
      ];
    }
    throw error;
  }

  const truncatedUrls: string[] = [];
  const processedItems = contextItems.map((item) => {
    if (item.content.length > charLimit) {
      truncatedUrls.push(url);
      return {
        ...item,
        content: item.content.substring(0, charLimit),
      };
    }
    return item;
  });

  if (truncatedUrls.length > 0) {
    processedItems.push({
      name: "Truncation warning",
      description: "",
      content: `The content from ${truncatedUrls.join(", ")} was truncated because it exceeded the ${charLimit} character limit. If you need more content, consider fetching specific sections or using a more targeted approach.`,
    });
  }

  return processedItems;
}
