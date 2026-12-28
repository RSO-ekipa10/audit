import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIRS, migrateTenantSchema, runMigrations, tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import type { MigrationDirectories } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { buildEntry } from "../../src/domain/audit-entry.js";
import type { AuditEntry, ChainHead } from "../../src/domain/audit-entry.js";
import { GENESIS_HASH, verifyChain } from "../../src/domain/hash-chain.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { EVENT_TIME, MARKET_ID, RecordingLogger, eventId, receivedEvent } from "../support/harness.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test".

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
const logger = new RecordingLogger();
const NOW = new Date("2026-11-01T10:00:00.000Z");
const tenant = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const [T1, T2, T3, T4, T5] = [1, 2, 3, 4, 5].map(tenant) as [string, string, string, string, string];

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("audit").start();
  pool = createPool(container.getConnectionUri(), 8);
  await runMigrations(pool, logger);
  for (const id of [T1, T2, T3, T4, T5]) await migrateTenantSchema(pool, id, NOW, logger);
  store = new PostgresStore(pool, logger);
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

const columns = async (schema: string, table: string): Promise<string[]> =>
  (await pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position", [schema, table])).rows.map(
    (row) => row.column_name,
  );

/** Raw statements on one connection with the tenant's schema on the search path, as the tenant migrations see it. */
async function inTenant<T>(tenantId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${tenantSchemaName(tenantId)}"`);
    return await work(client);
  } finally {
    await client.query("RESET search_path");
    client.release();
  }
}

/** The SQLSTATE and message of the error a statement raises; null when it succeeds. */
async function failure(statement: Promise<unknown>): Promise<{ code: string; message: string } | null> {
  try {
    await statement;
    return null;
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return { code: code ?? "none", message };
  }
}

const insert = (client: pg.PoolClient, entry: AuditEntry): Promise<unknown> =>
  client.query(
    `INSERT INTO audit_entries (seq, event_id, event_type, source, subject, actor, occurred_at, recorded_at, correlation_id, causation_id, payload, prev_hash, hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)`,
    [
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
    ],
  );

/** `count` chained entries the way the consumer appends them; `data` shapes each event's data. */
function chain(count: number, data: (n: number) => Record<string, unknown> = (n) => ({ marketId: MARKET_ID, n })): AuditEntry[] {
  const log: AuditEntry[] = [];
  let head: ChainHead | null = null;
  for (let n = 1; n <= count; n += 1) {
    const at = EVENT_TIME.getTime() + n * 1000;
    const entry = buildEntry(receivedEvent({ id: eventId(n), time: new Date(at).toISOString(), data: data(n) }), new Date(at + 5), head);
    log.push(entry);
    head = entry;
  }
  return log;
}

/** The whole log through the store, as the verification reads it. */
const readLog = (tenantId: string): Promise<AuditEntry[]> => store.tenantTransaction(tenantId, ({ entries }) => entries.readChain(0, 1000));

describe("the migrations", () => {
  it("leave a table alone that is in use for more than two seconds, let its writers through, and change it at the next try", async () => {
    await pool.query("CREATE DATABASE busy_table");
    const uri = new URL(container.getConnectionUri());
    uri.pathname = "/busy_table";
    const busy = createPool(uri.toString(), 3);
    const folder = await mkdtemp(join(tmpdir(), "audit-busy-"));
    try {
      await runMigrations(busy, logger);
      await writeFile(join(folder, "900_probe.sql"), "ALTER TABLE shared.inbox ADD COLUMN probe integer;\n");
      const newer = { shared: pathToFileURL(`${folder}/`), tenant: pathToFileURL(`${folder}/`) };
      const user = await busy.connect();
      try {
        // The version before, in the middle of its work.
        await user.query("BEGIN");
        await user.query("LOCK TABLE shared.inbox IN ROW EXCLUSIVE MODE");
        const refused = expect(runMigrations(busy, logger, newer)).rejects.toMatchObject({ code: "55P03" });
        await new Promise((resolve) => setTimeout(resolve, 500));
        // Behind the ALTER, and still within the limit of its statement.
        await busy.query("INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ('probe', $1, 'probe', $2)", [eventId(1), NOW]);
        await refused;
        await user.query("COMMIT");
      } finally {
        user.release();
      }
      await expect(runMigrations(busy, logger, newer)).resolves.toEqual({ shared: ["900_probe.sql"], tenants: {} });
    } finally {
      await busy.end();
      await rm(folder, { recursive: true, force: true });
    }
  });

  describe("of a newer version", () => {
    /** audit's own files and one more of the tenants' kind. */
    async function withNewer(work: (newer: MigrationDirectories) => Promise<void>): Promise<void> {
      const folder = await mkdtemp(join(tmpdir(), "audit-newer-"));
      try {
        await cp(MIGRATIONS_DIRS.tenant, folder, { recursive: true });
        await writeFile(join(folder, "900_probe.sql"), "CREATE TABLE probe (id integer);\n");
        await work({ shared: MIGRATIONS_DIRS.shared, tenant: pathToFileURL(`${folder}/`) });
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    }
    /** A database of its own, since the file above stays recorded. */
    async function withDatabase(name: string, work: (db: pg.Pool) => Promise<void>): Promise<void> {
      await pool.query(`CREATE DATABASE ${name}`);
      const uri = new URL(container.getConnectionUri());
      uri.pathname = `/${name}`;
      const db = createPool(uri.toString(), 3);
      try {
        await runMigrations(db, logger);
        await work(db);
      } finally {
        await db.end();
      }
    }
    const probed = async (db: pg.Pool, id: string): Promise<boolean> =>
      (await db.query<{ there: boolean }>("SELECT to_regclass($1) IS NOT NULL AS there", [`"${tenantSchemaName(id)}".probe`])).rows[0]?.there ?? false;

    it("reach a log that the version before has opened since the start, at the next look", () =>
      withDatabase("opened_late", (db) =>
        withNewer(async (newer) => {
          await runMigrations(db, logger, newer);
          await migrateTenantSchema(db, T1, NOW, logger);
          expect(await probed(db, T1)).toBe(false);

          await expect(runMigrations(db, logger, newer)).resolves.toEqual({ shared: [], tenants: { [tenantSchemaName(T1)]: ["900_probe.sql"] } });
          expect(await probed(db, T1)).toBe(true);
        }),
      ));

    it("make no empty log in the place of a lost one, but name it, and go on with the others", () =>
      withDatabase("lost_log", (db) =>
        withNewer(async (newer) => {
          for (const id of [T1, T2, T3]) await migrateTenantSchema(db, id, NOW, logger);
          for (const id of [T1, T2]) await db.query(`DROP SCHEMA "${tenantSchemaName(id)}" CASCADE`);
          // Half restored: the schema without its tables.
          await db.query(`CREATE SCHEMA "${tenantSchemaName(T2)}"`);
          const lines = new RecordingLogger();

          const report = await runMigrations(db, lines, newer);

          expect(report.tenants).toEqual({ [tenantSchemaName(T3)]: ["900_probe.sql"] });
          expect((await db.query("SELECT 1 FROM information_schema.tables WHERE table_schema = ANY($1)", [[T1, T2].map(tenantSchemaName)])).rowCount).toBe(0);
          expect(lines.lines.filter(({ level }) => level === "error").map(({ fields }) => fields)).toEqual([T1, T2].map((id) => ({ needsPerson: true, schema: tenantSchemaName(id) })));
        }),
      ));

    it("leave nothing of a file half done that the driver gave up on while the server went on", () =>
      withDatabase("slow_file", (db) =>
        withNewer(async (newer) => {
          for (const id of [T1, T2]) await migrateTenantSchema(db, id, NOW, logger);
          const slowly = `SELECT pg_sleep(0.4) WHERE current_schema() = '${tenantSchemaName(T1)}';\n`;
          await writeFile(new URL("901_slow.sql", newer.tenant), `CREATE TABLE slow (id integer);\n${slowly.repeat(4)}`);
          // Half a second for a statement and 1.5 s for the whole file, which takes 1.6 s.
          const impatient = createPool(db.options.connectionString ?? "", 1, 500);
          try {
            await expect(runMigrations(impatient, logger, newer)).rejects.toThrow("Query read timeout");
          } finally {
            await impatient.end();
          }

          await expect(runMigrations(db, logger, newer)).resolves.toMatchObject({ tenants: { [tenantSchemaName(T1)]: ["901_slow.sql"] } });
          await expect(runMigrations(db, logger, newer)).resolves.toEqual({ shared: [], tenants: {} });
        }),
      ));

    it("fail for one tenant without holding up the next, and end between two when told to", () =>
      withDatabase("one_fails", (db) =>
        withNewer(async (newer) => {
          for (const id of [T1, T2]) await migrateTenantSchema(db, id, NOW, logger);
          await expect(runMigrations(db, logger, newer, AbortSignal.abort())).resolves.toEqual({ shared: [], tenants: {} });
          // Somebody made the table by hand.
          await db.query(`CREATE TABLE "${tenantSchemaName(T1)}".probe (id integer)`);

          await expect(runMigrations(db, logger, newer)).rejects.toMatchObject({ code: "42P07" });

          expect(await probed(db, T2)).toBe(true);
        }),
      ));
  });

  it("make the shared schema with the registry and the inbox, and no outbox", async () => {
    expect(await columns("shared", "tenant_registry")).toEqual(["tenant_id", "schema_name", "created_at"]);
    expect(await columns("shared", "inbox")).toEqual(["consumer", "event_id", "event_type", "processed_at"]);
    expect(await columns("shared", "schema_migrations")).toEqual(["version", "checksum", "applied_at"]);
    expect(await columns("shared", "outbox")).toEqual([]);
  });

  it("make the same audit_entries in every tenant schema, with an index per filter", async () => {
    const expected = ["seq", "event_id", "event_type", "source", "subject", "actor", "occurred_at", "recorded_at", "correlation_id", "causation_id", "payload", "prev_hash", "hash"];
    for (const id of [T1, T2, T3, T4, T5]) expect(await columns(tenantSchemaName(id), "audit_entries")).toEqual(expected);
    const { rows } = await pool.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'audit_entries' ORDER BY indexname", [tenantSchemaName(T1)]);
    expect(rows.map((row) => row.indexname)).toEqual([
      "audit_entries_actor_idx",
      "audit_entries_correlation_idx",
      "audit_entries_event_id_key",
      "audit_entries_occurred_idx",
      "audit_entries_pkey",
      "audit_entries_subject_idx",
      "audit_entries_type_idx",
    ]);
  });

  it("keep each tenant's rows in its own schema", async () => {
    await inTenant(T1, (client) => insert(client, chain(1)[0] as AuditEntry));
    expect(await readLog(T1)).toHaveLength(1);
    expect(await readLog(T2)).toEqual([]);
  });
});

describe("the constraints of audit_entries", () => {
  const [first, second, third] = chain(3) as [AuditEntry, AuditEntry, AuditEntry];

  it("refuse a taken seq or event id, which the gapless numbering and the idempotence rest on", async () => {
    await inTenant(T1, async (client) => {
      // T1 holds `first` from above.
      expect((await failure(insert(client, { ...third, seq: 1, prevHash: GENESIS_HASH })))?.code).toBe("23505");
      expect((await failure(insert(client, { ...third, seq: 2, eventId: first.eventId })))?.code).toBe("23505");
      expect(await failure(insert(client, second))).toBeNull();
    });
  });

  it("let only seq 1 start from the genesis hash, and no seq below 1", async () => {
    await inTenant(T2, async (client) => {
      for (const bad of [{ ...first, prevHash: "ab".repeat(32) }, { ...second, prevHash: GENESIS_HASH }, { ...first, seq: 0 }]) {
        expect((await failure(insert(client, bad)))?.code).toBe("23514");
      }
    });
    expect(await readLog(T2)).toEqual([]);
  });

  it("refuse a hash that is not 64 lower-case hex digits, and empty or overlong text", async () => {
    await inTenant(T2, async (client) => {
      const bad: Partial<AuditEntry>[] = [{ hash: "abc" }, { hash: "AB".repeat(32) }, { prevHash: "zz".repeat(32) }, { eventId: "" }, { eventType: "" }, { source: "s".repeat(256) }, { subject: "" }, { actor: "" }, { correlationId: "c".repeat(256) }];
      for (const change of bad) expect((await failure(insert(client, { ...first, ...change })))?.code, JSON.stringify(change)).toBe("23514");
      expect(await failure(insert(client, { ...first, actor: null, correlationId: null, causationId: null }))).toBeNull();
    });
  });

  it("refuse a missing value where one is required", async () => {
    await inTenant(T3, async (client) => {
      for (const change of [{ occurredAt: null }, { subject: null }, { eventType: null }, { hash: null }]) {
        expect((await failure(insert(client, { ...first, ...change } as unknown as AuditEntry)))?.code, JSON.stringify(change)).toBe("23502");
      }
    });
  });
});

describe("append-only", () => {
  it("refuses UPDATE, DELETE and TRUNCATE by name, even when no row would change, and leaves the log as it was", async () => {
    const log = chain(3);
    await inTenant(T5, async (client) => {
      for (const entry of log) await insert(client, entry);
      for (const [operation, sql] of [
        ["UPDATE", "UPDATE audit_entries SET payload = '{}'::jsonb WHERE seq = 1"],
        ["UPDATE", "UPDATE audit_entries SET actor = 'mallory'"],
        ["UPDATE", "UPDATE audit_entries SET hash = hash WHERE false"],
        ["DELETE", "DELETE FROM audit_entries WHERE seq = 3"],
        ["DELETE", "DELETE FROM audit_entries WHERE false"],
        ["TRUNCATE", "TRUNCATE audit_entries"],
      ] as const) {
        expect(await failure(client.query(sql)), sql).toEqual({ code: "23001", message: `audit_entries is append-only: ${operation} is not allowed` });
      }
    });
    expect((await readLog(T5)).map((entry) => entry.hash)).toEqual(log.map((entry) => entry.hash));
  });

  it("refuses them inside a transaction too, and still takes new entries", async () => {
    await inTenant(T5, async (client) => {
      await client.query("BEGIN");
      expect((await failure(client.query("UPDATE audit_entries SET subject = 'x'")))?.code).toBe("23001");
      await client.query("ROLLBACK");
      expect(await failure(insert(client, chain(4)[3] as AuditEntry))).toBeNull();
    });
    expect((await readLog(T5)).map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
  });
});

describe("the hash chain through the database", () => {
  // jsonb reorders keys (by length, then text) and drops whitespace; the canonical text must not care.
  const awkward = (n: number): Record<string, unknown> => ({
    marketId: MARKET_ID,
    userId: `user-${n}`,
    question: 'Will "čaj" ☕ cost more than 2€? 😀',
    zzz: 1,
    a: { list: [1, 2.5, -0.125, 1e21, null, true, "x"], empty: {}, none: [] },
    a_much_longer_key: { b: 2, a: 1 },
    big: 123456789012345,
    n,
  });

  it("gives back exactly what was stored: payload, time and seq round-trip and the hashes verify", async () => {
    const log = chain(12, awkward);
    await inTenant(T3, async (client) => {
      for (const entry of log) await insert(client, entry);
    });
    const stored = await readLog(T3);
    expect(stored.map((entry) => entry.payload)).toEqual(log.map((entry) => entry.payload));
    expect(stored.map((entry) => entry.occurredAt.getTime())).toEqual(log.map((entry) => entry.occurredAt.getTime()));
    expect(verifyChain(stored)).toEqual({ valid: true, entries: 12, brokenAtSeq: null });
  });

  it("shows changes made with the trigger switched off, which takes more rights than the service needs", async () => {
    await inTenant(T4, async (client) => {
      for (const entry of chain(6)) await insert(client, entry);
    });
    expect(verifyChain(await readLog(T4)).valid).toBe(true);

    const bypass = (sql: string) =>
      inTenant(T4, async (client) => {
        await client.query("ALTER TABLE audit_entries DISABLE TRIGGER audit_entries_append_only");
        try {
          await client.query(sql);
        } finally {
          await client.query("ALTER TABLE audit_entries ENABLE TRIGGER audit_entries_append_only");
        }
      });
    await bypass("UPDATE audit_entries SET payload = jsonb_set(payload, '{n}', '999') WHERE seq = 3");
    expect(verifyChain(await readLog(T4))).toEqual({ valid: false, entries: 6, brokenAtSeq: 3 });
    await bypass("DELETE FROM audit_entries WHERE seq = 3");
    expect(verifyChain(await readLog(T4))).toEqual({ valid: false, entries: 5, brokenAtSeq: 4 });
    expect(await inTenant(T4, (client) => failure(client.query("DELETE FROM audit_entries")))).toMatchObject({ code: "23001" });
  });
});

describe("the store", () => {
  const appendEvent = (tenantId: string, n: number) =>
    store.tenantTransaction(tenantId, ({ entries }) => entries.append((head) => buildEntry(receivedEvent({ id: eventId(n), tenantid: tenantId }), NOW, head)));

  it("numbers concurrent appends of a tenant without gaps or forks, under the tenant's lock", async () => {
    const id = tenant(10);
    await migrateTenantSchema(pool, id, NOW, logger);

    const appended = await Promise.all(Array.from({ length: 20 }, (_, index) => appendEvent(id, index + 1)));

    expect(appended.map((entry) => entry?.seq ?? 0).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect(verifyChain(await readLog(id))).toEqual({ valid: true, entries: 20, brokenAtSeq: null });
  });

  it("stores an event id once and answers null for the repeat", async () => {
    const id = tenant(11);
    await migrateTenantSchema(pool, id, NOW, logger);
    expect(await appendEvent(id, 1)).toMatchObject({ seq: 1 });
    expect(await appendEvent(id, 1)).toBeNull();
    expect(await readLog(id)).toHaveLength(1);
  });

  it("makes a schema in the transaction that provisions it, and none when that transaction fails", async () => {
    const kept = tenant(12);
    const dropped = tenant(13);
    await store.tenantTransaction(kept, () => Promise.resolve(), { provisionAt: NOW });
    await expect(store.tenantTransaction(dropped, () => Promise.reject(new Error("work failed")), { provisionAt: NOW })).rejects.toThrow("work failed");

    expect(await readLog(kept)).toEqual([]);
    await expect(readLog(dropped)).rejects.toBeInstanceOf(TenantNotReady);
    const { rows } = await pool.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [tenantSchemaName(dropped)]);
    expect(rows).toEqual([]);
    // The registry row went with the schema, or the tenant would look ready and have no table.
    const registered = await pool.query<{ tenant_id: string }>("SELECT tenant_id FROM shared.tenant_registry WHERE tenant_id = ANY($1::uuid[])", [[kept, dropped]]);
    expect(registered.rows).toEqual([{ tenant_id: kept }]);
  });

  it("lets the files of a new tenant take longer than the pool lets a statement take, on the server and in the driver", async () => {
    const folder = await mkdtemp(join(tmpdir(), "audit-slow-"));
    // Past the 0.1 s of the server and the second more that the driver waits.
    await writeFile(join(folder, "001_slow.sql"), "SELECT pg_sleep(1.5);");
    const directory = pathToFileURL(`${folder}/`);
    const hurried = createPool(container.getConnectionUri(), 1, 100);
    try {
      await expect(migrateTenantSchema(hurried, tenant(14), NOW, logger, { shared: directory, tenant: directory })).resolves.toEqual(["001_slow.sql"]);
      await expect(hurried.query("SELECT pg_sleep(1.5)")).rejects.toMatchObject({ code: "57014" });
    } finally {
      await hurried.end();
      await rm(folder, { recursive: true });
    }
  });

  it("answers the readiness ping", async () => {
    await expect(store.ping()).resolves.toBeUndefined();
  });
});
