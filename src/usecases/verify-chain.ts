import type { AuditEntry } from "../domain/audit-entry.js";
import { ChainVerifier } from "../domain/hash-chain.js";
import type { VerifyResult } from "../domain/hash-chain.js";
import type { UseCaseDeps } from "./ports.js";

/** Entries per read: the log is never in memory whole. */
export const VERIFY_PAGE_SIZE = 500;

/**
 * Recomputes a tenant's hash chain from seq 1 to the end: no gap in the numbers, every entry linked to the hash before
 * it, every stored hash the hash of its fields. The log is read a page at a time and each page in a transaction of its
 * own, so a check borrows a pooled connection per page and never keeps one for the length of the log; the consumers and
 * the readiness probe always find one. Reading in pieces is sound because the log only grows: entries appended meanwhile
 * are checked when the read reaches them. A log without entries is valid; a tenant without a log is TenantNotReady.
 */
export async function verifyAuditChain(deps: UseCaseDeps, tenantId: string, pageSize: number = VERIFY_PAGE_SIZE): Promise<VerifyResult> {
  // A page of nothing would end the loop at once and call any log valid.
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError("The page size must be a whole number, 1 or more");
  const verifier = new ChainVerifier();
  let checkedTo = 0;
  let page: AuditEntry[];
  do {
    const afterSeq = checkedTo;
    page = await deps.store.tenantTransaction(tenantId, ({ entries }) => entries.readChain(afterSeq, pageSize));
    for (const entry of page) verifier.push(entry);
    checkedTo = page.at(-1)?.seq ?? checkedTo;
    // A full page may have more behind it; a log that ends on a page boundary costs one empty read.
  } while (page.length >= pageSize);
  return verifier.result();
}
