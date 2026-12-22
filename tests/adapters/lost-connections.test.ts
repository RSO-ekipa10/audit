import { EventEmitter } from "node:events";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { migrateTenantSchema, runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { EVENT_TIME, RecordingLogger, TENANT_A } from "../support/harness.js";

/**
 * A client as the pool hands it out: nobody listens to its errors, so one that is emitted throws. Once the connection
 * is lost, at the first statement that matches or by hand, every further statement fails, as pg's do.
 */
class Client extends EventEmitter {
  readonly statements: string[] = [];
  readonly release = vi.fn<(error?: Error) => void>();
  /** Statements the server turns down, on a connection that is fine otherwise. */
  refuse: RegExp | null = null;
  private isLost = false;

  constructor(private readonly loseAfter?: RegExp) {
    super();
  }

  query(asked: string | { text: string }): Promise<{ rows: unknown[]; rowCount: number }> {
    const statement = typeof asked === "string" ? asked : asked.text;
    if (this.isLost) return Promise.reject(new Error("Client has encountered a connection error and is not queryable"));
    this.statements.push(statement);
    if (this.refuse?.test(statement)) return Promise.reject(new Error(`refused: ${statement}`));
    if (this.loseAfter?.test(statement)) this.lose();
    // One row for the registry: the tenant has a schema.
    return Promise.resolve({ rows: statement.includes("tenant_registry WHERE") ? [{}] : [], rowCount: 0 });
  }

  lose(): void {
    this.isLost = true;
    this.emit("error", new Error("terminating connection due to administrator command"));
    this.emit("error", new Error("Connection terminated unexpectedly"));
  }
}

const poolOf = (client: Client) => ({ connect: () => Promise.resolve(client) }) as unknown as pg.Pool;
const failureOf = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);

describe("a connection that ends in the middle of the work", () => {
  const lost: [string, RegExp, (pool: pg.Pool) => Promise<unknown>][] = [
    ["an append", /set_config/, (pool) => new PostgresStore(pool).tenantTransaction(TENANT_A, () => Promise.resolve("done"))],
    ["a new tenant's schema", /pg_advisory_xact_lock/, (pool) => migrateTenantSchema(pool, TENANT_A, EVENT_TIME, new RecordingLogger())],
    ["the migrations", /pg_advisory_lock/, (pool) => runMigrations(pool, new RecordingLogger())],
  ];

  it.each(lost)("fails %s and not the process, and the client never goes out again", async (_what, loseAfter, work) => {
    const client = new Client(loseAfter);
    const failure = await failureOf(work(poolOf(client)));

    expect(failure).toMatchObject({ message: expect.stringContaining("not queryable") });
    expect(databaseUnavailable(failure)).toBe(true);
    // Released with an error, a client is closed by the pool.
    expect(client.release.mock.calls).toEqual([[expect.objectContaining({ message: expect.stringContaining("administrator command") })]]);
  });

  it("hands a healthy client back for the next one, without a listener left on it", async () => {
    const client = new Client();
    await expect(new PostgresStore(poolOf(client)).tenantTransaction(TENANT_A, () => Promise.resolve("done"))).resolves.toBe("done");

    expect(client.statements.at(0)).toBe("BEGIN");
    expect(client.statements.at(-1)).toBe("COMMIT");
    expect(client.release.mock.calls).toEqual([[undefined]]);
    expect(client.listenerCount("error")).toBe(0);
  });

  it("closes a client whose server went silent, without a rollback that would only wait as long again", async () => {
    const client = new Client();
    const silence = new Error("Query read timeout");
    const failure = await failureOf(new PostgresStore(poolOf(client)).tenantTransaction(TENANT_A, () => Promise.reject(silence)));

    expect(failure).toBe(silence);
    expect(databaseUnavailable(failure)).toBe(true);
    expect(client.statements).not.toContain("ROLLBACK");
    expect(client.release.mock.calls).toEqual([[silence]]);
  });

  it("closes a client whose rollback failed, and reports what went wrong before it", async () => {
    const client = new Client();
    client.refuse = /ROLLBACK/;
    const refusal = new Error("append failed");

    expect(await failureOf(new PostgresStore(poolOf(client)).tenantTransaction(TENANT_A, () => Promise.reject(refusal)))).toBe(refusal);
    expect(client.release.mock.calls).toEqual([[expect.any(Error)]]);
  });

  it("rolls back after any other failure and keeps the client", async () => {
    const client = new Client();
    await failureOf(new PostgresStore(poolOf(client)).tenantTransaction(TENANT_A, () => Promise.reject(new Error("canceling statement due to statement timeout"))));

    expect(client.statements.at(-1)).toBe("ROLLBACK");
    expect(client.release.mock.calls).toEqual([[undefined]]);
  });

  it("reports what ended the migrations, not that the lock could not be given back after it", async () => {
    const client = new Client();
    client.refuse = /CREATE SCHEMA|pg_advisory_unlock/;

    expect(await failureOf(runMigrations(poolOf(client), new RecordingLogger()))).toMatchObject({ message: expect.stringContaining("refused: CREATE SCHEMA") });
  });
});
