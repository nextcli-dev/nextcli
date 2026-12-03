/**
 * Whether an id names a file in the sessions folder: letters, digits, `_`,
 * `-` and `.`, not starting with a dot. An id can come from a file
 * (`/import`) or a flag (`cn serve --id`), so `../x` must not leave the
 * folder.
 */
export function isValidSessionId(sessionId: string): boolean {
  return /^[\w-][\w.-]*$/.test(sessionId);
}
