// 57014 is the statement timeout, 57P0x a server that stops or starts, 53300 one without a free connection; the rest are
// Node's, from the socket.
const CODES: ReadonlySet<string> = new Set([
  "57014", "57P01", "57P02", "57P03", "53300",
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH",
]);

// pg gives these no code: a full pool, and a connection that ended in the middle of a query.
const MESSAGES: ReadonlySet<string> = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
  "Connection terminated unexpectedly",
  "Client has encountered a connection error and is not queryable",
]);

/** The database is out of reach, starting, or too busy: the same request may well pass a moment later. */
export function databaseUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as { code?: unknown };
  // Class 08 is every connection exception.
  if (typeof code === "string") return CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code);
  return MESSAGES.has(error.message);
}
