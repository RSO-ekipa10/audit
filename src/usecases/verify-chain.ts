import type { AuditEntry, ChainHead } from "../domain/audit-entry.js";
import { ChainVerifier, hashHolds } from "../domain/hash-chain.js";
import type { VerifyResult } from "../domain/hash-chain.js";
import type { UseCaseDeps } from "./ports.js";

/** Entries per read: the log is never in memory whole. */
export const VERIFY_PAGE_SIZE = 500;
/** Entries per check: about 5 s of hashing, well within the 30 s after which the gateway gives up. */
export const VERIFY_MAX_ENTRIES = 100_000;

export interface VerifyOptions {
  /** The last entry of the piece before, with the hash it had; the check starts with the next one. Without it at seq 1. */
  after?: ChainHead | null | undefined;
  /** The check ends early once this is aborted: nobody waits for the answer any more. */
  signal?: AbortSignal | undefined;
  maxEntries?: number | undefined;
  pageSize?: number;
}

export interface VerifiedPiece extends VerifyResult {
  /** The `after` of the next piece, also past a break; null when the check has reached the end of the log. */
  next: ChainHead | null;
}

/**
 * Recomputes a piece of a tenant's hash chain, from seq 1 or after a given entry: no gap in the numbers, every entry
 * linked to the hash before it, every stored hash the hash of its fields. A log only grows, so checking all of it in one
 * go would sooner or later take longer than anybody waits.
 *
 * The entry a piece starts after has to be in the log with the hash given for it, or the pieces would not add up: it is
 * the first broken one when it was changed or cut off since. Its fields are checked again: they may have changed since
 * the piece before, and whoever kept a hash of the newest entry has had no piece before.
 *
 * The log is read a page at a time and each page in a transaction of its own, so a check borrows a pooled connection per
 * page and never keeps one for its whole length; the consumers and the readiness probe always find one. Entries appended
 * meanwhile are checked when the read reaches them. A log begins together with its first entry, so one without entries
 * has been emptied and is broken at seq 1; a tenant without a log is TenantNotReady.
 */
export async function verifyAuditChain(deps: UseCaseDeps, tenantId: string, options: VerifyOptions = {}): Promise<VerifiedPiece> {
  const { after = null, signal, maxEntries = VERIFY_MAX_ENTRIES, pageSize = VERIFY_PAGE_SIZE } = options;
  // Reading nothing would end the loop at once and call any log valid.
  for (const size of [maxEntries, pageSize]) if (!Number.isInteger(size) || size < 1) throw new RangeError("The size of a page or a piece must be a whole number, 1 or more");
  const read = (afterSeq: number, limit: number): Promise<AuditEntry[]> =>
    deps.store.tenantTransaction(tenantId, ({ entries }) => entries.readChain(afterSeq, limit));

  if (after !== null) {
    const [start] = await read(after.seq - 1, 1);
    if (start?.seq !== after.seq || start.hash !== after.hash || !hashHolds(start)) return { valid: false, entries: 0, brokenAtSeq: after.seq, next: null };
  }
  const verifier = new ChainVerifier(after);
  const checkedTo = (): number => verifier.last?.seq ?? 0;
  let left = maxEntries;
  let more: boolean;
  do {
    const limit = Math.min(pageSize, left);
    const page = await read(checkedTo(), limit);
    for (const entry of page) verifier.push(entry);
    left -= page.length;
    // A full page may have more behind it; a log that ends on a page boundary costs one empty read.
    more = page.length >= limit;
  } while (more && left > 0 && !signal?.aborted);
  if (more && !signal?.aborted) more = (await read(checkedTo(), 1)).length > 0;
  if (verifier.last === null && !signal?.aborted) return { valid: false, entries: 0, brokenAtSeq: 1, next: null };
  return { ...verifier.result(), next: more ? verifier.last : null };
}
