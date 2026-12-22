import type pg from "pg";
import type { AuditEntry, ChainHead } from "../../domain/audit-entry.js";
import type { JsonValue } from "../../domain/json.js";
import type { EntryQuery, EntryRepository, InboxRepository } from "../../usecases/ports.js";

type Queryable = Pick<pg.PoolClient, "query">;

// Shared tables carry the "shared." prefix; audit_entries is named bare, under the search path useTenantSchema set for
// the transaction. Nothing here names a tenant schema, and nothing updates, deletes or truncates audit_entries: the log
// is appended to and read, and the migration's trigger refuses the rest anyway.

/** First key of the two-key advisory lock that serializes one tenant's appends; the second is a hash of the tenant id. */
export const APPEND_LOCK_NAMESPACE = 726_010;

export function inboxRepository(db: Queryable): InboxRepository {
  return {
    async markProcessed(consumer, event, at) {
      const { rowCount } = await db.query(
        "INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ($1, $2, $3, $4) ON CONFLICT (consumer, event_id) DO NOTHING",
        [consumer, event.id, event.type, at],
      );
      return rowCount === 1;
    },
  };
}

const INBOX_PURGE_BATCH = 5000;

/**
 * In batches, each a statement of its own: the first purge meets everything since the service began, and a single DELETE
 * that ran into the statement timeout would do so every time. inbox_processed_idx finds the rows.
 */
export async function purgeInbox(db: Queryable, olderThan: Date): Promise<number> {
  let purged = 0;
  let removed: number;
  do {
    const { rowCount } = await db.query(
      `DELETE FROM shared.inbox
        WHERE (consumer, event_id) IN (SELECT consumer, event_id FROM shared.inbox WHERE processed_at < $1 ORDER BY processed_at LIMIT ${INBOX_PURGE_BATCH})`,
      [olderThan],
    );
    removed = rowCount ?? 0;
    purged += removed;
  } while (removed >= INBOX_PURGE_BATCH);
  return purged;
}

interface EntryRow {
  seq: string;
  event_id: string;
  event_type: string;
  source: string;
  subject: string;
  actor: string | null;
  occurred_at: Date;
  recorded_at: Date;
  correlation_id: string | null;
  causation_id: string | null;
  payload: JsonValue;
  prev_hash: string;
  hash: string;
}

const COLUMNS = "seq, event_id, event_type, source, subject, actor, occurred_at, recorded_at, correlation_id, causation_id, payload, prev_hash, hash";

// pg returns a bigint as text; no seq comes anywhere near 2^53.
const toEntry = (row: EntryRow): AuditEntry => ({
  seq: Number(row.seq),
  eventId: row.event_id,
  eventType: row.event_type,
  source: row.source,
  subject: row.subject,
  actor: row.actor,
  occurredAt: row.occurred_at,
  recordedAt: row.recorded_at,
  correlationId: row.correlation_id,
  causationId: row.causation_id,
  payload: row.payload,
  prevHash: row.prev_hash,
  hash: row.hash,
});

const valuesOf = (entry: AuditEntry): unknown[] => [
  entry.seq,
  entry.eventId,
  entry.eventType,
  entry.source,
  entry.subject,
  entry.actor,
  entry.occurredAt,
  entry.recordedAt,
  entry.correlationId,
  entry.causationId,
  JSON.stringify(entry.payload),
  entry.prevHash,
  entry.hash,
];

/** The log of the tenant whose schema is on the search path; the connection must be inside a transaction. */
export function entryRepository(db: Queryable, tenantId: string): EntryRepository {
  return {
    async append(build) {
      // A transaction lock: COMMIT, ROLLBACK or a dropped connection releases it, so a crashed consumer cannot keep it.
      // Taken before the end is read, so the tenant's next append waits and then reads this entry as the end.
      await db.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [APPEND_LOCK_NAMESPACE, tenantId.toLowerCase()]);
      const { rows } = await db.query<{ seq: string; hash: string }>("SELECT seq, hash FROM audit_entries ORDER BY seq DESC LIMIT 1");
      const last = rows[0];
      const head: ChainHead | null = last === undefined ? null : { seq: Number(last.seq), hash: last.hash };
      const entry = build(head);
      const { rowCount } = await db.query(
        `INSERT INTO audit_entries (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13) ON CONFLICT (event_id) DO NOTHING`,
        valuesOf(entry),
      );
      return rowCount === 1 ? entry : null;
    },

    async list(query: EntryQuery) {
      const conditions: string[] = [];
      const values: unknown[] = [];
      const where = (value: unknown, condition: (placeholder: string) => string): void => {
        values.push(value);
        conditions.push(condition(`$${values.length}`));
      };
      if (query.types.length > 0) where(query.types, (p) => `event_type = ANY(${p}::text[])`);
      if (query.from !== null) where(query.from, (p) => `occurred_at >= ${p}`);
      if (query.to !== null) where(query.to, (p) => `occurred_at <= ${p}`);
      if (query.correlationId !== null) where(query.correlationId, (p) => `correlation_id = ${p}`);
      if (query.actor !== null) where(query.actor, (p) => `actor = ${p}`);
      if (query.subject !== null) where(query.subject, (p) => `subject = ${p}`);
      if (query.before !== null) where(query.before, (p) => `seq < ${p}`);
      values.push(query.limit);
      const filter = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const { rows } = await db.query<EntryRow>(`SELECT ${COLUMNS} FROM audit_entries ${filter} ORDER BY seq DESC LIMIT $${values.length}`, values);
      return rows.map(toEntry);
    },

    async readChain(afterSeq, limit) {
      const { rows } = await db.query<EntryRow>(`SELECT ${COLUMNS} FROM audit_entries WHERE seq > $1 ORDER BY seq LIMIT $2`, [afterSeq, limit]);
      return rows.map(toEntry);
    },
  };
}
