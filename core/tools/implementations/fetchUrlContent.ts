import {
  fetchUrlContent,
  type PageFetch,
  type ParseHtml,
} from "@nextcli/fetch/page";
import { JSDOM } from "jsdom";

import { ToolImpl } from ".";
import { getStringArg } from "../parseArgs";

const parseHtml: ParseHtml = (html) => new JSDOM(html).window.document;

export const fetchUrlContentImpl: ToolImpl = async (args, extras) => {
  const url = getStringArg(args, "url");
  return (await fetchUrlContent(
    url,
    extras.fetch as PageFetch,
    parseHtml,
  )) as Awaited<ReturnType<ToolImpl>>;
};
