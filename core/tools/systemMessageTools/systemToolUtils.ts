import { generateOpenAIToolCallId } from "@nextcli/tool-logic";

import { ToolCallDelta } from "../..";

export { generateOpenAIToolCallId };

export function closeTag(openingTag: string): string {
  return `</${openingTag.slice(1)}`;
}

export function splitAtCodeblocksAndNewLines(content: string) {
  return content.split(/(```|\n)/g).filter(Boolean);
}

export function createDelta(
  name: string,
  args: string,
  id: string,
): ToolCallDelta {
  return {
    type: "function",
    function: {
      name,
      arguments: args,
    },
    id,
  };
}
