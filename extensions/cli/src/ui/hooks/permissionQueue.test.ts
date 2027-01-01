import { describe, expect, it } from "vitest";

import { requestToShow } from "./permissionQueue.js";
import type { ActivePermissionRequest } from "./useChat.types.js";

const request = (
  requestId: string,
  background?: boolean,
): ActivePermissionRequest => ({
  requestId,
  toolName: "Bash",
  toolArgs: {},
  ...(background !== undefined && {
    subagent: { name: "tester", toolCallId: requestId, background },
  }),
});
const idle = { typing: false, questionShown: false };
const shown = (
  requests: ActivePermissionRequest[],
  shownId: string | undefined,
  state = idle,
) => requestToShow(requests, shownId, state)?.requestId;

describe("requestToShow", () => {
  it("shows the oldest, and says how many wait", () => {
    expect(
      requestToShow([request("a", true), request("b")], undefined, idle),
    ).toMatchObject({ requestId: "a", waiting: 2 });
    expect(requestToShow([], "a", idle)).toBeNull();
  });

  it("keeps the one on screen until it is answered", () => {
    // "a" came first, but waited while the user typed
    const requests = [request("a", true), request("b")];

    expect(shown(requests, "b")).toBe("b");
    expect(shown([requests[0]], "b")).toBe("a");
  });

  it("holds only a background subagent's request while the user types", () => {
    const typing = { ...idle, typing: true };

    expect(shown([request("a", true)], undefined, typing)).toBeUndefined();
    // Typed at its prompt: the keys go to the input from then on
    expect(shown([request("a", true)], "a", typing)).toBeUndefined();
    expect(shown([request("a", true), request("b")], undefined, typing)).toBe(
      "b",
    );
    // The turn waits for this subagent
    expect(shown([request("a", false)], undefined, typing)).toBe("a");
  });

  it("waits for the main agent's question, unless it is on screen", () => {
    const question = { ...idle, questionShown: true };

    expect(shown([request("a")], undefined, question)).toBeUndefined();
    expect(shown([request("a")], "a", question)).toBe("a");
  });
});
