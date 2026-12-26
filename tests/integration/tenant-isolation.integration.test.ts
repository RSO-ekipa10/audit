import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations, tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { createLogger } from "../../src/logger.js";
import { createUseCases } from "../../src/usecases/application.js";
import { recordEventHandler } from "../../src/usecases/record-event.js";
import { buildApp } from "../../src/web/app.js";
import { openapi } from "../support/contracts.js";
import { NEVER_BUSY, RecordingLogger, TENANT_A, TENANT_B, TestClock, eventId, receivedEvent, tenantCreated } from "../support/harness.js";
import { AUDIENCE, ISSUER, createTestKeys } from "../support/tokens.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test". Real tokens and a real PostgreSQL: the
// schemas are what keeps the logs apart, so the in-memory store would prove nothing.

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
/** The operations that need a token, by operationId. */
const guarded = Object.values(openapi["paths"] as Record<string, Record<string, { operationId: string; security?: unknown[] }>>)
  .flatMap((item) => Object.entries(item).filter(([method]) => METHODS.has(method)))
  .map(([, operation]) => operation)
  .filter(({ security }) => security?.length !== 0)
  .map(({ operationId }) => operationId);

/** Both tenants write about the same person and the same correlation id, so every filter matches in both logs. */
const SHARED = { correlationid: "corr-shared", type: "si.chance.payments.DepositSucceeded.v1" };

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let keys: Awaited<ReturnType<typeof createTestKeys>>;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("audit").start();
  pool = createPool(container.getConnectionUri(), 4);
  const logger = new RecordingLogger();
  await runMigrations(pool, logger);
  const deps = { store: new PostgresStore(pool, logger), clock: new TestClock(), logger };
  const record = recordEventHandler(deps, "audit-test");
  await record(receivedEvent(tenantCreated(TENANT_A, 1)));
  await record(receivedEvent(tenantCreated(TENANT_B, 2)));
  for (const [n, tenantid, amount] of [[10, TENANT_A, 111], [11, TENANT_A, 112], [20, TENANT_B, 221]] as const) {
    await record(receivedEvent({ ...SHARED, id: eventId(n), tenantid, data: { depositId: `dep-${n}`, userId: "user-1", amount } }));
  }
  keys = await createTestKeys();
  app = buildApp({
    logger: createLogger("silent", "test"),
    auth: { issuer: ISSUER, audience: AUDIENCE, getKey: keys.getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" },
    health: { ping: () => deps.store.ping(), isDraining: () => false, refusedConsumers: () => [] },
    useCases: createUseCases(deps),
    load: NEVER_BUSY,
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await container?.stop();
});

/** GET as the admin of one tenant, while everything else a caller can send names the other one. */
async function as(tenant: string, url: string) {
  const other = tenant === TENANT_A ? TENANT_B : TENANT_A;
  const authorization = `Bearer ${await keys.sign({ sub: "admin-1", roles: ["tenant-admin"], organization: [tenant] })}`;
  const response = await app.inject({ method: "GET", url, headers: { authorization, "x-tenant-id": other, baggage: `tenant.id=${other}` } });
  return { status: response.statusCode, body: response.json<any>() };
}

const eventIds = (body: { items: { eventId: string }[] }) => body.items.map((entry) => entry.eventId).sort();

const cases: Record<string, () => Promise<void>> = {
  async listAuditEntries() {
    const own = { [TENANT_A]: [1, 10, 11], [TENANT_B]: [2, 20] };
    for (const [tenant, ids] of Object.entries(own)) {
      const other = tenant === TENANT_A ? TENANT_B : TENANT_A;
      expect(eventIds((await as(tenant, `/v1/audit?tenantId=${other}`)).body)).toEqual(ids.map(eventId));
      const filtered = await as(tenant, `/v1/audit?type=${SHARED.type}&correlationId=${SHARED.correlationid}`);
      expect(eventIds(filtered.body)).toEqual(ids.slice(1).map(eventId));
    }
    // A cursor holds a place in A's log; in B's it may only page B's entries.
    const page = await as(TENANT_A, "/v1/audit?limit=1");
    const next = await as(TENANT_B, `/v1/audit?cursor=${encodeURIComponent(page.body.nextCursor)}`);
    expect(next.status).toBe(200);
    expect(next.body.items.length).toBeGreaterThan(0);
    expect([2, 20].map(eventId)).toEqual(expect.arrayContaining(eventIds(next.body)));
  },

  async verifyAuditChain() {
    await pool.query(`ALTER TABLE ${tenantSchemaName(TENANT_A)}.audit_entries DISABLE TRIGGER USER`);
    await pool.query(`UPDATE ${tenantSchemaName(TENANT_A)}.audit_entries SET correlation_id = 'forged' WHERE seq = 2`);

    expect((await as(TENANT_A, "/v1/audit/verify")).body).toMatchObject({ valid: false, brokenAtSeq: 2 });
    expect((await as(TENANT_B, "/v1/audit/verify")).body).toMatchObject({ valid: true, entries: 2, brokenAtSeq: null });
  },
};

describe("a tenant never reaches another one's log", () => {
  it("has a case for every operation behind a token", () => {
    expect(Object.keys(cases).sort()).toEqual([...guarded].sort());
  });

  it.each(Object.entries(cases))("%s", (_operation, isolated) => isolated());
});
