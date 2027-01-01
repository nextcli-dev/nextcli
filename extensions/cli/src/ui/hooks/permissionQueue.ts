import type { ActivePermissionRequest } from "./useChat.types.js";

/**
 * The request the prompt shows, of those that wait, oldest first. The one on
 * screen stays until it is answered, so an answer never goes to another one.
 * While the user types a message, a background subagent's request waits: its
 * prompt would take the keys they type.
 *
 * @param shownId the request on screen now
 * @param questionShown the main agent's question is on screen
 */
export function requestToShow(
  requests: ActivePermissionRequest[],
  shownId: string | undefined,
  { typing, questionShown }: { typing: boolean; questionShown: boolean },
): ActivePermissionRequest | null {
  const showable = requests.filter(
    ({ subagent }) => !(typing && subagent?.background),
  );
  const shown = showable.find(({ requestId }) => requestId === shownId);
  const next = shown ?? (questionShown ? undefined : showable[0]);
  return next ? { ...next, waiting: requests.length } : null;
}
