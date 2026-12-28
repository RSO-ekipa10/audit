import { createHash } from "node:crypto";
import type { AuditEntry, ChainHead } from "./audit-entry.js";
import { canonicalJson } from "./json.js";

// Each entry carries the previous entry's hash and its own, so a changed, removed, inserted or reordered entry breaks the
// chain from there on. contracts/README.md states the rule for anyone checking a log without this code; the tests pin
// its worked example.

/** prev_hash of seq 1: 32 zero bytes. */
export const GENESIS_HASH = "0".repeat(64);

const HEX_256 = /^[0-9a-f]{64}$/;

/** Everything the hash covers: the entry without its own hash and without recordedAt. */
export type HashedFields = Omit<AuditEntry, "hash" | "recordedAt">;

/** The stored entry as a check sees it; recordedAt plays no part. */
export type ChainedEntry = Omit<AuditEntry, "recordedAt">;

/**
 * The canonical text of the hashed fields, keyed by the database column names. occurred_at is UTC with milliseconds;
 * a missing actor, correlation or causation id is null.
 */
export function canonicalEntry(entry: HashedFields): string {
  const fields = {
    seq: entry.seq,
    prev_hash: entry.prevHash,
    event_id: entry.eventId,
    event_type: entry.eventType,
    source: entry.source,
    subject: entry.subject,
    actor: entry.actor,
    occurred_at: entry.occurredAt.toISOString(),
    correlation_id: entry.correlationId,
    causation_id: entry.causationId,
    payload: entry.payload,
  };
  // The payload counts its levels from 0, as when it was accepted.
  return canonicalJson(fields, -1);
}

/** Lower-case hex SHA-256 of the previous hash's 32 bytes followed by the UTF-8 canonical text. */
export function computeHash(entry: HashedFields): string {
  if (!HEX_256.test(entry.prevHash)) throw new TypeError("prevHash must be 64 lower-case hex digits");
  return createHash("sha256").update(Buffer.from(entry.prevHash, "hex")).update(canonicalEntry(entry), "utf8").digest("hex");
}

/** Whether the stored hash is the one its fields give. */
export const hashHolds = (entry: ChainedEntry): boolean => HEX_256.test(entry.prevHash) && computeHash(entry) === entry.hash;

/** The first fault of an entry: a seq that does not follow, a link to the wrong predecessor, or a hash its fields do not give. */
export type ChainBreak = "seq" | "prev_hash" | "hash";

/** Checks an entry against its predecessor (null before the first entry). */
export function findBreak(entry: ChainedEntry, previous: ChainHead | null): ChainBreak | null {
  const expectedSeq = previous === null ? 1 : previous.seq + 1;
  const expectedPrev = previous === null ? GENESIS_HASH : previous.hash;
  if (entry.seq !== expectedSeq) return "seq";
  if (entry.prevHash !== expectedPrev || !HEX_256.test(entry.prevHash)) return "prev_hash";
  return hashHolds(entry) ? null : "hash";
}

export interface VerifyResult {
  valid: boolean;
  /** Entries checked, also those past a break. */
  entries: number;
  /** seq of the first broken entry; after a removed entry, the one that follows the gap. */
  brokenAtSeq: number | null;
}

/**
 * Checks a log in seq order one entry at a time, so a caller can stream pages from the database instead of holding the
 * whole log. Past the first break it keeps going (each entry against the one stored before it) so the count is complete.
 * It starts at seq 1 or behind the entry it is given.
 */
export class ChainVerifier {
  private checked = 0;
  private firstBreak: number | null = null;

  constructor(private previous: ChainHead | null = null) {}

  /** The entry checked last, or the one it started behind; null at the start of the log. */
  get last(): ChainHead | null {
    return this.previous;
  }

  push(entry: ChainedEntry): void {
    this.checked += 1;
    if (this.firstBreak === null && findBreak(entry, this.previous) !== null) this.firstBreak = entry.seq;
    this.previous = { seq: entry.seq, hash: entry.hash };
  }

  result(): VerifyResult {
    return { valid: this.firstBreak === null, entries: this.checked, brokenAtSeq: this.firstBreak };
  }
}

/** Checks a log held in memory; an empty one is valid. */
export function verifyChain(entries: Iterable<ChainedEntry>): VerifyResult {
  const verifier = new ChainVerifier();
  for (const entry of entries) verifier.push(entry);
  return verifier.result();
}
