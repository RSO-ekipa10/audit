// 57014 is the statement timeout, 25P03 the one of an idle transaction, 40P01 a deadlock that ended with this side giving
// way, 57P0x a server that stops or starts, 53300 one without a free connection. While a restored database takes the place
// of this one, it lets nobody in (55000) and for a moment has another name (3D000). The rest are Node's, from the socket.
const CODES: ReadonlySet<string> = new Set([
  "57014", "25P03", "40P01", "57P01", "57P02", "57P03", "53300", "55000", "3D000",
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH",
]);

/** pg's own limit ran out: the server said nothing, not even that the statement took too long. */
const SILENT = "Query read timeout";

// pg gives these no code: a full pool, and a connection that ended in the middle of a query.
const MESSAGES: ReadonlySet<string> = new Set([
  SILENT,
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

/** The connection still waits for an answer nobody expects any more, so nothing else can be asked on it. */
export const connectionSilent = (error: unknown): error is Error => error instanceof Error && error.message === SILENT;
