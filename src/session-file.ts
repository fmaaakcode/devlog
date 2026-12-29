/** A session id as a file name. Claude's ids (UUIDs) pass through unchanged; an id
 *  that had to be cleaned gets a hash of the original, so `id.1` and `id_1` stop
 *  sharing one ledger. */
export function sessionFile(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return safe === sessionId ? safe : `${safe}-${Bun.hash(sessionId).toString(36)}`;
}
