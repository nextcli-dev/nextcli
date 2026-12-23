type TextBearingPart = { type: string; text?: string };

/** Text of a message, dropping image parts. Hosts share this with the IDE. */
export function stripImages(
  messageContent: string | readonly TextBearingPart[],
): string {
  if (typeof messageContent === "string") {
    return messageContent;
  }
  return messageContent
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

function randomLettersAndNumbers(length: number): string {
  const characters =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let result = "";
  for (let i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return result;
}

/** OpenAI-style tool call id: `call_` plus 24 letters and digits. */
export function generateOpenAIToolCallId(): string {
  return `call_${randomLettersAndNumbers(24)}`;
}

/**
 * Last n segments of a filesystem path. Separators may be `/` or `\`.
 * The result always uses `/`. n <= 0 yields an empty string.
 */
export function getLastNPathParts(filepath: string, n: number): string {
  if (n <= 0) {
    return "";
  }
  return filepath.split(/[\\/]/).slice(-n).join("/");
}

export function removeQuotesAndEscapes(input: string): string {
  let output = input.trim();
  output = output.replaceAll("“", '"');
  output = output.replaceAll("”", '"');
  output = output.replaceAll("‘", "'");
  output = output.replaceAll("’", "'");
  output = output.replaceAll('\\"', '"');
  output = output.replaceAll("\\'", "'");
  output = output.replaceAll("\\n", "\n");
  output = output.replaceAll("\\t", "\t");
  output = output.replaceAll("\\\\", "\\");
  while (
    (output.startsWith('"') && output.endsWith('"')) ||
    (output.startsWith("'") && output.endsWith("'"))
  ) {
    output = output.slice(1, -1);
  }
  while (output.startsWith("`") && output.endsWith("`")) {
    output = output.slice(1, -1);
  }
  return output;
}

/** Shared by both hosts' chat-title requests. */
export const titleMaxTokens = 16;
export const titlePrompt =
  "Given the following... please reply with a title for the chat that is 3-4 words in length, all words used should be directly related to the content of the chat, avoid using verbs unless they are directly related to the content of the chat, no additional text or explanation, you don't need ending punctuation.\n\n";

export { ContinueError, ContinueErrorReason, getRootCause } from "./errors.js";
export type { EditOperation } from "./edit/types.js";
export {
  FOUND_MULTIPLE_FIND_STRINGS_ERROR,
  trimEmptyLines,
  validateSingleEdit,
} from "./edit/findAndReplaceUtils.js";
export {
  findSearchMatch,
  findSearchMatches,
  type SearchMatchResult,
} from "./edit/findSearchMatch.js";
export {
  executeFindAndReplace,
  executeMultiFindAndReplace,
} from "./edit/performReplace.js";
export { validateMultiEdit } from "./edit/multiEditValidation.js";
export { toLf, usesCrlf } from "./lineEndings.js";

/** Drops fenced code and think blocks, then trims. Titles use this. */
export function removeCodeBlocksAndTrim(text: string): string {
  const withoutCode = text.replace(/```[\s\S]*?```/g, "");
  return withoutCode.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}
