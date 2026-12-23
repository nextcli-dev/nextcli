import {
  fetchFavicon as readFavicon,
  findFaviconPath as findIcon,
  getFaviconBase64 as readFaviconBase64,
  type PageFetch,
  type ParseHtml,
} from "@nextcli/fetch/page";
import { JSDOM } from "jsdom";

const parseHtml: ParseHtml = (html) => new JSDOM(html).window.document;

export function findFaviconPath(
  url: URL,
  fetchFn: PageFetch = fetch as PageFetch,
): Promise<string | undefined> {
  return findIcon(url, fetchFn, parseHtml);
}

export function getFaviconBase64(
  faviconUrl: string,
  fetchFn: PageFetch = fetch as PageFetch,
): Promise<string | undefined> {
  return readFaviconBase64(faviconUrl, fetchFn);
}

export function fetchFavicon(
  url: URL,
  fetchFn: PageFetch = fetch as PageFetch,
): Promise<string | undefined> {
  return readFavicon(url, fetchFn, parseHtml);
}
