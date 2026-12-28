// Ports: everything a use case needs from the outside world, as interfaces; the adapters implement them (ADR-001).
// The log is only read and appended to: no port has a method that changes or removes an entry.
import type { AuditEntry, ChainHead } from "../domain/audit-entry.js";
import type { ReceivedEvent } from "../domain/envelope.js";

export interface Clock {
  now(): Date;
}

export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

/** A list request: every filter that is set narrows the result, all of them together; the rest is a page of the log. */
export interface EntryQuery {
  /** Any of these exact event types; empty means every type. */
  types: readonly string[];
  /** occurred_at at or after. */
  from: Date | null;
  /** occurred_at at or before. */
  to: Date | null;
  correlationId: string | null;
  actor: string | null;
  subject: string | null;
  /** Only seq below this (the cursor); null starts at the newest. */
  before: number | null;
  limit: number;
}

/** One tenant's log, inside the transaction that picked the tenant (Store.tenantTransaction). */
export interface EntryRepository {
  /**
   * Takes the tenant's append lock, reads the end of the chain, hands it to `build` and stores the result, so two
   * appends of a tenant never see the same end. Null, and nothing stored, when the event id is in the log already.
   */
  append(build: (head: ChainHead | null) => AuditEntry): Promise<AuditEntry | null>;
  /** Matching entries, newest (highest seq) first. */
  list(query: EntryQuery): Promise<AuditEntry[]>;
  /** Up to `limit` entries after `afterSeq` (0 for the start), in seq order: a page for the verification. */
  readChain(afterSeq: number, limit: number): Promise<AuditEntry[]>;
}

export interface InboxRepository {
  /**
   * Notes that the consumer handled the event: true the first time, false for a redelivery. Called in the entry's
   * transaction, so the row exists exactly when the entry does.
   */
  markProcessed(consumer: string, event: { id: string; type: string }, at: Date): Promise<boolean>;
}

/** What a transaction on one tenant can use. */
export interface TenantRepositories {
  inbox: InboxRepository;
  entries: EntryRepository;
}

export interface TenantTransactionOptions {
  /**
   * For TenantCreated: create, migrate and register the tenant's schema first, in the same transaction, stamped with
   * this time. Without it a tenant that has no schema yet is TenantNotReady.
   */
  provisionAt?: Date;
}

export interface Store {
  /** A cheap round trip, for readiness. */
  ping(): Promise<void>;
  /**
   * The work and its commit on one tenant, or nothing at all when the work throws. The only place a tenant's schema is
   * picked; TenantNotReady when it has none.
   */
  tenantTransaction<T>(tenantId: string, work: (repositories: TenantRepositories) => Promise<T>, options?: TenantTransactionOptions): Promise<T>;
  /** Whether the consumer has handled the event, whether or not its tenant still has a log. */
  wasProcessed(consumer: string, eventId: string): Promise<boolean>;
  /** Forgets the events handled before `olderThan`, whatever their tenant, and returns how many; their entries stay. */
  purgeInbox(olderThan: Date): Promise<number>;
}

export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
}

/** The consumer's handling of one valid envelope: resolves after the commit, throws to have the event delivered again. */
export type ConsumedEventHandler = (event: ReceivedEvent) => Promise<void>;
