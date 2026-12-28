import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { runMigrations, tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import type { ReceivedEvent } from "../../src/domain/envelope.js";
import { GENESIS_HASH, verifyChain } from "../../src/domain/hash-chain.js";
import { createUseCases } from "../../src/usecases/application.js";
import type { UseCases } from "../../src/usecases/application.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import type { ListInput } from "../../src/usecases/list-entries.js";
import type { Store, UseCaseDeps } from "../../src/usecases/ports.js";
import { recordEventHandler } from "../../src/usecases/record-event.js";
import { verifyAuditChain } from "../../src/usecases/verify-chain.js";
import { MARKET_ID, RecordingLogger, TestClock, eventId, receivedEvent, tenantCreated } from "../support/harness.js";
import { parseSamples } from "../support/metrics.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test". The use cases over the real store and
// PostgreSQL 18: an event in through the consumer's handler, the log out through list and verify.
// Event ids are unique over all tenants, as the publishers' UUIDv7 are: the inbox knows an event by consumer and id.

const POOL_SIZE = 8;
const INTACT = (entries: number) => ({ valid: true, entries, brokenAtSeq: null });

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
const logger = new RecordingLogger();
const clock = new TestClock();

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("audit").start();
  pool = createPool(container.getConnectionUri(), POOL_SIZE);
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

const tenant = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const over = (target: Store): UseCaseDeps => ({ store: target, clock, logger });
/** The handler of the durable consumer `name`, over PostgreSQL unless another store is given. */
const consumer = (name: string, target: Store = store, options?: { provisionTenants: boolean }) => recordEventHandler(over(target), name, options);
const api = (target: Store = store): UseCases => createUseCases(over(target));

const created = (tenantId: string, n: number): ReceivedEvent => receivedEvent(tenantCreated(tenantId, n));
const eventOf = (tenantId: string, n: number, overrides: Record<string, unknown> = {}): ReceivedEvent => receivedEvent({ id: eventId(n), tenantid: tenantId, ...overrides });
/** The tenant's whole log through the use case, oldest first. */
const logOf = async (tenantId: string) => (await api().listEntries(tenantId, { limit: 100 })).items.reverse();

const rows = async (sql: string, values: unknown[]): Promise<number> => (await pool.query(sql, values)).rowCount ?? 0;
const schemas = (tenantId: string) => rows("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [tenantSchemaName(tenantId)]);
const registryRows = (tenantId: string) => rows("SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1 AND schema_name = $2", [tenantId, tenantSchemaName(tenantId)]);
const inboxRows = (name: string, n: number) => rows("SELECT 1 FROM shared.inbox WHERE consumer = $1 AND event_id = $2", [name, eventId(n)]);

describe("recording an event", () => {
  it("TenantCreated makes the schema, registers it and becomes the first entry, with its inbox row", async () => {
    const id = tenant(1);
    expect(await schemas(id)).toBe(0);

    await consumer("audit-tenants")(created(id, 1));

    expect([await schemas(id), await registryRows(id), await inboxRows("audit-tenants", 1)]).toEqual([1, 1, 1]);
    expect(await logOf(id)).toEqual([expect.objectContaining({ seq: 1, eventId: eventId(1), eventType: "si.chance.tenants.TenantCreated.v1", subject: id, prevHash: GENESIS_HASH, recordedAt: clock.now() })]);
  });

  it("an event of a tenant without a schema is TenantNotReady and leaves no inbox row and no schema", async () => {
    const id = tenant(2);
    await expect(consumer("audit-markets")(eventOf(id, 2))).rejects.toBeInstanceOf(TenantNotReady);
    expect([await schemas(id), await registryRows(id), await inboxRows("audit-markets", 2)]).toEqual([0, 0, 0]);
    // Its inbox row was rolled back with it, so the redelivery after TenantCreated is recorded.
    await consumer("audit-tenants")(created(id, 3));
    await consumer("audit-markets")(eventOf(id, 2));
    expect((await logOf(id)).map((entry) => entry.eventId)).toEqual([eventId(3), eventId(2)]);
  });

  it("a TenantCreated on a stream that may not open logs is an event of a tenant without one", async () => {
    const id = tenant(3);
    await expect(consumer("audit-markets", store, { provisionTenants: false })(created(id, 4))).rejects.toBeInstanceOf(TenantNotReady);
    expect(await schemas(id)).toBe(0);
  });

  it("a TenantCreated that comes again makes no empty log in the place of a lost one, and fails until that one is restored", async () => {
    const id = tenant(21);
    const schema = `"${tenantSchemaName(id)}"`;
    await consumer("audit-tenants")(created(id, 95));
    await consumer("audit-markets")(eventOf(id, 96));
    await pool.query(`ALTER SCHEMA ${schema} RENAME TO lost`);

    // The same consumer finds it in its inbox and is done; one that never saw it has to wait.
    await consumer("audit-tenants")(created(id, 95));
    await expect(consumer("audit-again")(created(id, 95))).rejects.toThrow("has to be restored");
    expect([await schemas(id), await registryRows(id), await inboxRows("audit-again", 95)]).toEqual([0, 1, 0]);
    // As a restore that has only begun leaves it.
    await pool.query(`CREATE SCHEMA ${schema}`);
    await expect(consumer("audit-again")(created(id, 95))).rejects.toThrow("has to be restored");

    await pool.query(`DROP SCHEMA ${schema}`);
    await pool.query(`ALTER SCHEMA lost RENAME TO ${schema}`);
    await consumer("audit-again")(created(id, 95));
    expect((await logOf(id)).map((entry) => entry.eventId)).toEqual([eventId(95), eventId(96)]);
  });

  it("the events of an organization that was removed make no new log when they are read again", async () => {
    const id = tenant(22);
    await consumer("audit-tenants")(created(id, 97));
    await consumer("audit-markets")(eventOf(id, 98));
    await pool.query(`DROP SCHEMA "${tenantSchemaName(id)}" CASCADE`);
    await pool.query("DELETE FROM shared.tenant_registry WHERE tenant_id = $1", [id]);

    await consumer("audit-tenants")(created(id, 97));
    await consumer("audit-markets")(eventOf(id, 98));

    expect([await schemas(id), await registryRows(id)]).toEqual([0, 0]);
  });

  it("a redelivery adds nothing, and an id another consumer recorded is skipped without a gap", async () => {
    const id = tenant(4);
    const [tenants, payments] = [consumer("audit-tenants"), consumer("audit-payments")];
    await tenants(created(id, 10));
    await payments(eventOf(id, 11));
    await payments(eventOf(id, 11));
    await tenants(eventOf(id, 11));
    await payments(eventOf(id, 12));

    const log = await logOf(id);
    expect(log.map((entry) => [entry.seq, entry.eventId])).toEqual([[1, eventId(10)], [2, eventId(11)], [3, eventId(12)]]);
    expect(verifyChain(log)).toEqual(INTACT(3));
    // The second consumer's inbox row stays, so it will not try that id again.
    expect([await inboxRows("audit-payments", 11), await inboxRows("audit-tenants", 11)]).toEqual([1, 1]);
    // Asked itself: the log refuses an id twice too, and would hide an inbox that lets every event through.
    const again = store.tenantTransaction(id, ({ inbox }) => inbox.markProcessed("audit-payments", { id: eventId(11), type: "again" }, clock.now()));
    await expect(again).resolves.toBe(false);
  });

  it("a purge takes the old inbox rows, more than one batch of them, and an event that comes again still adds no entry", async () => {
    const id = tenant(20);
    await consumer("audit-tenants")(created(id, 90));
    await consumer("audit-markets")(eventOf(id, 91));
    const old = new Date(clock.now().getTime() - 60_000);
    await pool.query("INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) SELECT 'audit-old', 'old-' || n, 't', $1 FROM generate_series(1, 12000) AS n", [old]);

    // Up to the rows of now, which stay.
    await expect(store.purgeInbox(clock.now())).resolves.toBe(12_000);
    expect(await inboxRows("audit-markets", 91)).toBe(1);

    await pool.query("UPDATE shared.inbox SET processed_at = $1 WHERE event_id = $2", [old, eventId(91)]);
    await expect(store.purgeInbox(clock.now())).resolves.toBe(1);
    await consumer("audit-markets")(eventOf(id, 91));
    expect((await logOf(id)).map((entry) => entry.eventId)).toEqual([eventId(90), eventId(91)]);
  });

  it("thirty events from three consumers at once get 2 to 31 with no gap and no fork", async () => {
    const id = tenant(5);
    const consumers = ["audit-payments", "audit-markets", "audit-trading"].map((name) => consumer(name));
    await consumer("audit-tenants")(created(id, 100));

    // Ten rounds, every consumer with an event of its own in each, and none awaited before the last is sent.
    const appends = Array.from({ length: 10 }, (_, round) => consumers.map((record, at) => record(eventOf(id, 101 + round * 3 + at, { data: { marketId: `m-${round}-${at}` } }))));
    await Promise.all(appends.flat());

    const log = await logOf(id);
    expect(log.map((entry) => entry.seq)).toEqual(Array.from({ length: 31 }, (_, n) => n + 1));
    expect(verifyChain(log)).toEqual(INTACT(31));
    expect(await verifyAuditChain(over(store), id, { pageSize: 7 })).toMatchObject(INTACT(31));
  });
});

describe("the tenant's schema", () => {
  it("is never named from an id that is no UUID: the transaction is refused before it takes a connection", async () => {
    const connect = vi.spyOn(pool, "connect");
    try {
      await expect(store.tenantTransaction("x'; DROP SCHEMA shared; --", () => Promise.resolve())).rejects.toThrow("must be a UUID");
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
    expect(await rows("SELECT 1 FROM information_schema.schemata WHERE schema_name = 'shared'", [])).toBe(1);
  });

  it("is on the search path for its transaction only: no pooled connection keeps it", async () => {
    const id = tenant(6);
    await consumer("audit-tenants")(created(id, 200));
    await Promise.all(Array.from({ length: POOL_SIZE }, () => store.tenantTransaction(id, ({ entries }) => entries.readChain(0, 1))));

    const clients = await Promise.all(Array.from({ length: POOL_SIZE }, () => pool.connect()));
    try {
      for (const client of clients) {
        const { rows: shown } = await client.query<{ search_path: string }>("SHOW search_path");
        expect(shown[0]?.search_path).not.toContain("tenant_");
      }
    } finally {
      for (const client of clients) client.release();
    }
  });
});

describe("PostgreSQL and the in-memory store", () => {
  const P = tenant(7);
  const Q = tenant(8);
  const OPENED = "si.chance.markets.MarketOpened.v1";
  const TRADED = "si.chance.trading.TradeExecuted.v1";
  const hour = (h: number): string => `2026-11-01T${String(h).padStart(2, "0")}:00:00.000Z`;
  // What jsonb reorders, and what a float or a wide character could lose on the way.
  const awkward = { marketId: MARKET_ID, userId: "user-1", text: 'Čšž 😀 \\ "quoted"', big: 12345678901, float: 0.1, nested: { b: [1, { z: null, a: true }], a: "x" } };
  const events: ReceivedEvent[] = [
    created(P, 300),
    eventOf(P, 301, { type: OPENED, time: hour(11), correlationid: "c-1", data: { marketId: MARKET_ID, adminId: "admin-1" } }),
    eventOf(P, 302, { type: "si.chance.payments.DepositSucceeded.v1", time: hour(12), correlationid: "c-2", data: { depositId: "d-1", userId: "user-1" } }),
    eventOf(P, 303, { type: TRADED, time: hour(13), correlationid: "c-2", data: awkward }),
    eventOf(P, 304, { type: "si.chance.future.WidgetRetired.v9", time: hour(14), correlationid: undefined, causationid: undefined, data: [1, "two"] }),
    eventOf(P, 305, { time: hour(15), data: {} }),
    eventOf(P, 306),
    created(Q, 320),
    eventOf(Q, 321, { type: OPENED, time: hour(11), correlationid: "c-1", data: { marketId: "market-of-q", adminId: "admin-1" } }),
  ];
  const questions: ListInput[] = [
    {},
    { limit: 3 },
    { type: [OPENED] },
    { type: [`${OPENED},${TRADED}`] },
    { from: hour(12), to: hour(14) },
    { correlationId: "c-2" },
    { actor: "user-1" },
    { subject: MARKET_ID },
    { type: [OPENED], actor: "admin-1", from: hour(11) },
    { subject: "nothing-has-this" },
  ];
  const memory = new MemoryStore();

  beforeAll(async () => {
    for (const target of [store, memory]) {
      const record = consumer("audit-parity", target);
      for (const event of events) await record(event);
    }
  });

  it.each(questions)("answer the list %j alike, hashes included", async (question) => {
    expect(await api().listEntries(P, question)).toEqual(await api(memory).listEntries(P, question));
  });

  it("give back the payload as it was recorded, whatever jsonb does to it", async () => {
    const [traded] = (await api().listEntries(P, { type: [TRADED] })).items;
    expect(traded?.payload).toEqual(awkward);
  });

  it("page alike, each page ending where the next begins", async () => {
    const pagesOf = async (useCases: UseCases): Promise<number[][]> => {
      const pages: number[][] = [];
      let cursor: string | null = null;
      do {
        const page = await useCases.listEntries(P, { limit: 2, ...(cursor === null ? {} : { cursor }) });
        pages.push(page.items.map((entry) => entry.seq));
        cursor = page.nextCursor;
      } while (cursor !== null);
      return pages;
    };
    expect(await pagesOf(api())).toEqual([[7, 6], [5, 4], [3, 2], [1]]);
    expect(await pagesOf(api(memory))).toEqual([[7, 6], [5, 4], [3, 2], [1]]);
  });

  it("verify alike", async () => {
    expect(await api().verifyChain(P)).toMatchObject(INTACT(7));
    expect(await api(memory).verifyChain(P)).toMatchObject(INTACT(7));
  });

  it("verify a log piece by piece alike, and notice an end that was cut off", async () => {
    for (const deps of [over(store), over(memory)]) {
      const first = await verifyAuditChain(deps, P, { maxEntries: 3, pageSize: 2 });
      expect(first).toMatchObject({ valid: true, entries: 3, brokenAtSeq: null, next: { seq: 3 } });
      expect(await verifyAuditChain(deps, P, { after: first.next })).toEqual({ ...INTACT(4), next: null });
      const beyond = { seq: 8, hash: first.next?.hash ?? "" };
      expect(await verifyAuditChain(deps, P, { after: beyond })).toEqual({ valid: false, entries: 0, brokenAtSeq: 8, next: null });
    }
  });

  it("keep tenants apart: the same filter over another tenant finds only that tenant's entries", async () => {
    for (const useCases of [api(), api(memory)]) {
      expect((await useCases.listEntries(Q, { correlationId: "c-1" })).items.map((entry) => entry.eventId)).toEqual([eventId(321)]);
      expect((await useCases.listEntries(P, { correlationId: "c-1" })).items.map((entry) => entry.eventId)).toEqual([eventId(301)]);
      expect(await useCases.verifyChain(Q)).toMatchObject(INTACT(2));
    }
  });
});

describe("verifying a log the database owner changed", () => {
  it("names the changed entry, still counts the ones after it, and keeps naming it when a later one is deleted", async () => {
    const id = tenant(9);
    const record = consumer("audit-tamper");
    await record(created(id, 400));
    for (let n = 1; n <= 8; n += 1) await record(eventOf(id, 400 + n, { data: { marketId: `m-${n}`, n } }));
    expect(await api().verifyChain(id)).toMatchObject(INTACT(9));

    // The service's own statements cannot do this: the trigger has to be switched off first, which only the owner may.
    const table = `"${tenantSchemaName(id)}".audit_entries`;
    await expect(pool.query(`UPDATE ${table} SET payload = '{}'::jsonb WHERE seq = 5`)).rejects.toMatchObject({ code: "23001" });
    await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER audit_entries_append_only`);
    try {
      await pool.query(`UPDATE ${table} SET payload = '{"marketId": "m-4", "n": 40}'::jsonb WHERE seq = 5`);
      expect(await verifyAuditChain(over(store), id, { pageSize: 4 })).toMatchObject({ valid: false, entries: 9, brokenAtSeq: 5 });
      await pool.query(`DELETE FROM ${table} WHERE seq = 7`);
      expect(await verifyAuditChain(over(store), id, { pageSize: 4 })).toMatchObject({ valid: false, entries: 8, brokenAtSeq: 5 });
      expect(await api().verifyChain(id)).toEqual({ valid: false, entries: 8, brokenAtSeq: 5, next: null });
    } finally {
      await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER audit_entries_append_only`);
    }
    // Reading goes on as before; only verify tells.
    expect((await logOf(id)).map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 8, 9]);
  });
});

describe("the pool's gauges", () => {
  it("follow a real pool of one connection: held, waited for, idle again", async () => {
    const single = createPool(container.getConnectionUri(), 1);
    const { registry } = createMetrics({ tenantOf: () => null, version: "test", pool: single });
    const gauges = async () => {
      const samples = parseSamples(await registry.metrics());
      const valueOf = (name: string, state?: string) => samples.find((sample) => sample.name === name && sample.labels["state"] === state)?.value;
      return { total: valueOf("db_pool_connections", "total"), idle: valueOf("db_pool_connections", "idle"), waiting: valueOf("db_pool_waiting_clients") };
    };

    try {
      expect(await gauges()).toEqual({ total: 0, idle: 0, waiting: 0 });

      const held = await single.connect();
      expect(await gauges()).toEqual({ total: 1, idle: 0, waiting: 0 });

      // The readiness probe's ping, as a store on this pool sends it: with the only connection held, it queues.
      const queued = new PostgresStore(single, logger).ping();
      expect(await gauges()).toEqual({ total: 1, idle: 0, waiting: 1 });

      held.release();
      await queued;
      expect(await gauges()).toEqual({ total: 1, idle: 1, waiting: 0 });
    } finally {
      await single.end();
    }
  });
});
