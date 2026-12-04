/** What isValidSessionId accepts, for an error message */
export const SESSION_ID_RULE =
  'use letters, digits, "_", "-" and ".", and not "sessions" or a Windows device name such as NUL';

/**
 * Whether an id names a session's own file in the sessions folder: letters,
 * digits, `_`, `-` and `.`, not starting with a dot. An id can come from a
 * file (`/import`) or a flag (`cn serve --id`), so `../x` must not leave the
 * folder.
 *
 * Two names are refused in any case, as the default macOS and Windows
 * volumes ignore it: `sessions`, as `sessions.json` is the folder's index,
 * and the names Windows keeps for devices, which `NUL.json` and
 * `NUL.v2.json` still open.
 */
export function isValidSessionId(sessionId: string): boolean {
  return (
    /^[\w-][\w.-]*$/.test(sessionId) &&
    !/^sessions$/i.test(sessionId) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(sessionId)
  );
}
