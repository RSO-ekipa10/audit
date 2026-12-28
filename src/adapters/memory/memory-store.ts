import type { AuditEntry } from "../../domain/audit-entry.js";
import { isUuid } from "../../domain/envelope.js";
import { TenantNotReady } from "../../usecases/errors.js";
import type { EntryQuery, EntryRepository, InboxRepository, Store, TenantRepositories, TenantTransactionOptions } from "../../usecases/ports.js";

const matches = (entry: AuditEntry, query: EntryQuery): boolean =>
  (query.types.length === 0 || query.types.includes(entry.eventType)) &&
  (query.from === null || entry.occurredAt.getTime() >= query.from.getTime()) &&
  (query.to === null || entry.occurredAt.getTime() <= query.to.getTime()) &&
  (query.correlationId === null || entry.correlationId === query.correlationId) &&
  (query.actor === null || entry.actor === query.actor) &&
  (query.subject === null || entry.subject === query.subject) &&
  (query.before === null || entry.seq < query.before);

/**
 * The store of APP_ENV=local and of the unit tests, behaving like the PostgreSQL one: a transaction works on what it
 * staged and keeps it only when the work resolves. Transactions run one at a time, which stands in for the per-tenant
 * append lock. An unprovisioned tenant is TenantNotReady, an event id is in a tenant's log once, entries are frozen.
 */
export class MemoryStore implements Store {
  private readonly tenants = new Set<string>();
  /** When each event was handled, by "consumer event-id", like the primary key of shared.inbox. */
  private readonly processed = new Map<string, Date>();
  private readonly logs = new Map<string, AuditEntry[]>();
  private queue: Promise<unknown> = Promise.resolve();

  ping(): Promise<void> {
    return Promise.resolve();
  }

  tenantTransaction<T>(tenantId: string, work: (repositories: TenantRepositories) => Promise<T>, options: TenantTransactionOptions = {}): Promise<T> {
    if (!isUuid(tenantId)) return Promise.reject(new Error("A tenant id must be a UUID"));
    const run = this.queue.then(() => this.runOne(tenantId.toLowerCase(), work, options));
    // The next transaction waits for this one, whether it commits or fails.
    this.queue = run.catch(() => undefined);
    return run;
  }

  wasProcessed(consumer: string, eventId: string): Promise<boolean> {
    return Promise.resolve(this.processed.has(`${consumer} ${eventId}`));
  }

  purgeInbox(olderThan: Date): Promise<number> {
    const old = [...this.processed].filter(([, at]) => at < olderThan);
    for (const [key] of old) this.processed.delete(key);
    return Promise.resolve(old.length);
  }

  private async runOne<T>(tenantId: string, work: (repositories: TenantRepositories) => Promise<T>, options: TenantTransactionOptions): Promise<T> {
    if (!this.tenants.has(tenantId) && options.provisionAt === undefined) throw new TenantNotReady(tenantId);
    const committed = this.logs.get(tenantId) ?? [];
    const staged: AuditEntry[] = [];
    const stagedInbox = new Map<string, Date>();
    const all = (): AuditEntry[] => [...committed, ...staged];

    const inbox: InboxRepository = {
      markProcessed: (consumer, event, at) => {
        const key = `${consumer} ${event.id}`;
        if (this.processed.has(key) || stagedInbox.has(key)) return Promise.resolve(false);
        stagedInbox.set(key, at);
        return Promise.resolve(true);
      },
    };
    const entries: EntryRepository = {
      append: (build) => {
        const last = all().at(-1);
        const entry = build(last === undefined ? null : { seq: last.seq, hash: last.hash });
        if (all().some((known) => known.eventId === entry.eventId)) return Promise.resolve(null);
        staged.push(Object.freeze(entry));
        return Promise.resolve(entry);
      },
      list: (query) => Promise.resolve(all().filter((entry) => matches(entry, query)).reverse().slice(0, query.limit)),
      readChain: (afterSeq, limit) => Promise.resolve(all().filter((entry) => entry.seq > afterSeq).slice(0, limit)),
    };

    const result = await work({ inbox, entries });
    this.tenants.add(tenantId);
    this.logs.set(tenantId, all());
    for (const [key, at] of stagedInbox) this.processed.set(key, at);
    return result;
  }
}
