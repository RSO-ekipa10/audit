import { EventEmitter } from "node:events";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeStatement, traceDatabase } from "../../src/adapters/tracing/database.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { RecordingLogger } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";

// The ways a pool can be asked that this service has no use for; tests/integration has the real pool and server.

describe("describeStatement", () => {
  it.each([
    ["SELECT * FROM shared.tenants WHERE id = $1 FOR UPDATE", "SELECT", "shared.tenants"],
    ["\n  INSERT INTO shared.outbox (id, payload) VALUES ($1, $2::jsonb)", "INSERT", "shared.outbox"],
    ["INSERT INTO shared.queue (key) VALUES ($1) ON CONFLICT (key) DO UPDATE SET due_at = now()", "INSERT", "shared.queue"],
    ["update shared.outbox set published_at = $2 where id = $1", "UPDATE", "shared.outbox"],
    ["DELETE FROM shared.outbox WHERE published_at < $1", "DELETE", "shared.outbox"],
    ["SELECT t.*, (SELECT count(*)::int FROM shared.memberships m WHERE m.tenant_id = t.id) AS members FROM shared.tenants t", "SELECT", "shared.tenants"],
    ["SELECT count(*)::int AS count FROM shared.tenants", "SELECT", "shared.tenants"],
    ["-- What comes from the tenant's rows.\nCREATE TABLE things (id uuid);\n-- Taken from it.\nCREATE INDEX things_idx ON things (id);", "CREATE", null],
    ["COMMIT", "COMMIT", null],
    ["SELECT 1", "SELECT", null],
    ["SELECT 'a mail from ana@example.com'", "SELECT", null],
    ["", "SQL", null],
  ])("reads %j", (sql, operation, table) => {
    expect(describeStatement(sql)).toEqual({ name: table === null ? operation : `${operation} ${table}`, operation, table });
  });

  it.each([
    ["SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", "SELECT set_config"],
    ["SELECT pg_advisory_xact_lock(hashtextextended('tenants:create:' || $1, 0))", "SELECT pg_advisory_xact_lock"],
  ])("names the function that %j calls, which is no table", (sql, name) => {
    expect(describeStatement(sql)).toEqual({ name, operation: "SELECT", table: null });
  });
});

describe("a traced pool", () => {
  let store: Awaited<ReturnType<typeof startTraceStore>>;
  let tracing: Tracing;
  beforeEach(async () => {
    store = await startTraceStore();
    tracing = await startTracing({ service: "things", version: "test", endpoint: store.url, tenantOf: () => null, logger: new RecordingLogger() });
  });
  afterEach(async () => {
    await tracing.stop();
    await store.close();
  });

  function fakePool() {
    const query = vi.fn((..._args: unknown[]): unknown => Promise.resolve({ rows: [] }));
    const connect = vi.fn((..._args: unknown[]): unknown => Promise.resolve({}));
    const pool = Object.assign(new EventEmitter(), { query, connect }) as unknown as pg.Pool;
    traceDatabase(pool);
    return { pool, query, connect };
  }

  it("leaves alone what is outside a trace, asked with a callback, or a cursor", async () => {
    const { pool, query, connect } = fakePool();
    const callback = () => undefined;
    const cursor = { submit: () => undefined, text: "SELECT 1" };
    query.mockReturnValueOnce("outside").mockReturnValueOnce("callback").mockReturnValueOnce(cursor);

    expect(pool.query("SELECT 1")).toBe("outside");
    await pool.connect();
    await inSpan("work", {}, () => {
      expect(pool.query("SELECT 1", callback)).toBe("callback");
      expect(pool.query(cursor as unknown as string)).toBe(cursor);
      pool.connect(callback);
      return Promise.resolve();
    });
    await tracing.stop();

    expect(query.mock.calls).toEqual([["SELECT 1"], ["SELECT 1", callback], [cursor]]);
    expect(connect.mock.calls).toEqual([[], [callback]]);
    expect(store.spans().map(({ name }) => name)).toEqual(["work"]);
  });

  it("takes a statement as an object too, and hands on what it was given", async () => {
    const { pool, query } = fakePool();
    const statement = { name: "by-id", text: "SELECT * FROM shared.tenants WHERE id = $1", values: ["private-id"] };

    await inSpan("work", {}, () => pool.query(statement));
    await tracing.stop();

    expect(query.mock.calls).toEqual([[statement]]);
    expect(store.spans().map(({ name }) => name)).toEqual(["SELECT shared.tenants", "work"]);
    expect(store.raw()).not.toMatch(/private-id|by-id/);
  });
});
