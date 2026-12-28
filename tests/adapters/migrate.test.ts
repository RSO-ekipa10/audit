import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIRS, provisionTenantSchema, quoteIdentifier, readMigrationFiles, tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import { RecordingLogger, TENANT_A } from "../support/harness.js";

const SCHEMA_A = `tenant_${TENANT_A.replaceAll("-", "")}`;
const NOW = new Date("2026-11-01T10:00:00.000Z");

/** A client that records each statement and answers the reads the runner makes. */
function recordingDb(recorded: { version: string; checksum: string }[] = [], registered: { schema: string; there: boolean }[] = []) {
  const statements: { sql: string; values: unknown[] | undefined; limitMs?: number | undefined }[] = [];
  const db = {
    query: (statement: string | { text: string; values: unknown[]; query_timeout?: number }, given?: unknown[]) => {
      const { text: sql, values, query_timeout: limitMs } = typeof statement === "string" ? { text: statement, values: given } : statement;
      statements.push({ sql, values, limitMs });
      if (sql.startsWith("SELECT version, checksum")) return Promise.resolve({ rows: recorded });
      if (sql.startsWith("SELECT schema_name")) return Promise.resolve({ rows: registered });
      if (sql.includes("current_setting('search_path')")) return Promise.resolve({ rows: [{ path: '"$user", public' }] });
      return Promise.resolve({ rows: [] });
    },
  } as unknown as Pick<pg.PoolClient, "query">;
  return { db, statements };
}

let folder: URL;
beforeAll(async () => {
  const path = await mkdtemp(join(tmpdir(), "audit-migrations-"));
  folder = pathToFileURL(`${path}/`);
  await writeFile(join(path, "002_second.sql"), "CREATE TABLE b (id int);");
  await writeFile(join(path, "001_first.sql"), "CREATE TABLE a (id int);");
  await writeFile(join(path, "README.md"), "not SQL");
  await writeFile(join(path, "3_short.sql"), "too few digits");
  await writeFile(join(path, "004_Upper.sql"), "upper case");
});
afterAll(() => rm(folder, { recursive: true, force: true }));

describe("tenantSchemaName", () => {
  it("is tenant_ and the id's 32 hex digits in lower case", () => {
    expect(tenantSchemaName(TENANT_A.toUpperCase())).toBe(SCHEMA_A);
    expect(SCHEMA_A).toMatch(/^tenant_[0-9a-f]{32}$/);
  });

  it.each(["", "acme", "tenant_x", TENANT_A.slice(0, -1), `${TENANT_A}; DROP SCHEMA shared`, 'x"; --'])("refuses %j", (value) => {
    expect(() => tenantSchemaName(value)).toThrow("A tenant id must be a UUID");
  });

  it("is quoted for the places that take no parameter, with inner quotes doubled", () => {
    expect(quoteIdentifier(SCHEMA_A)).toBe(`"${SCHEMA_A}"`);
    expect(quoteIdentifier('a"b')).toBe('"a""b"');
  });
});

describe("readMigrationFiles", () => {
  it("reads the service's own shared and tenant files", async () => {
    const [shared, tenant] = await Promise.all([readMigrationFiles(MIGRATIONS_DIRS.shared), readMigrationFiles(MIGRATIONS_DIRS.tenant)]);
    expect(shared.map((file) => file.version)).toEqual(["001_init.sql"]);
    expect(tenant.map((file) => file.version)).toEqual(["001_init.sql"]);
    expect(tenant[0]?.sql).toContain("CREATE TABLE audit_entries");
  });

  it("takes NNN_name.sql files only, in order, each with the SHA-256 of its text", async () => {
    const files = await readMigrationFiles(folder);
    expect(files.map((file) => file.version)).toEqual(["001_first.sql", "002_second.sql"]);
    expect(files[0]?.checksum).toBe(createHash("sha256").update("CREATE TABLE a (id int);").digest("hex"));
  });
});

describe("provisionTenantSchema", () => {
  const dirs = () => ({ shared: folder, tenant: folder });

  it("locks, makes the schema, runs the files with the schema alone on the path, puts the path back, then registers the tenant", async () => {
    const { db, statements } = recordingDb();

    await expect(provisionTenantSchema(db, TENANT_A, NOW, new RecordingLogger(), dirs())).resolves.toEqual(["001_first.sql", "002_second.sql"]);

    const steps = statements.map(({ sql, values }) => (sql.includes("set_config") ? `path ${String(values?.[0])}` : sql.split(" (")[0]));
    expect(steps).toEqual([
      // Before the lock: a starting instance may hold it for longer than a request's statement gets.
      "SET LOCAL statement_timeout = 30000",
      "SELECT pg_advisory_xact_lock($1)",
      expect.stringContaining("FROM shared.tenant_registry"),
      `CREATE SCHEMA IF NOT EXISTS "${SCHEMA_A}"`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA_A}".schema_migrations`,
      `SELECT version, checksum FROM "${SCHEMA_A}".schema_migrations`,
      "SELECT current_setting('search_path') AS path",
      `path "${SCHEMA_A}"`,
      "CREATE TABLE a",
      'path "$user", public',
      `INSERT INTO "${SCHEMA_A}".schema_migrations`,
      "SELECT current_setting('search_path') AS path",
      `path "${SCHEMA_A}"`,
      "CREATE TABLE b",
      'path "$user", public',
      `INSERT INTO "${SCHEMA_A}".schema_migrations`,
      "INSERT INTO shared.tenant_registry",
    ]);
    // The driver waits a little longer than the server lets each of them take, the files as well as the lock.
    expect(new Set(statements.slice(1).map(({ limitMs }) => limitMs))).toEqual(new Set([31_000]));
    // Inside the caller's transaction: no BEGIN or COMMIT of its own.
    expect(statements.some(({ sql }) => /^(BEGIN|COMMIT)/.test(sql))).toBe(false);
    expect(statements.at(-1)?.values).toEqual([TENANT_A, SCHEMA_A, NOW]);
  });

  it("applies nothing to a schema that has every file, and registers the tenant again harmlessly", async () => {
    const files = await readMigrationFiles(folder);
    const { db, statements } = recordingDb(files.map(({ version, checksum }) => ({ version, checksum })));

    await expect(provisionTenantSchema(db, TENANT_A, NOW, new RecordingLogger(), dirs())).resolves.toEqual([]);

    expect(statements.filter(({ sql }) => sql.startsWith("CREATE TABLE a") || sql.startsWith("CREATE TABLE b"))).toEqual([]);
    expect(statements.at(-1)?.sql).toContain("ON CONFLICT (tenant_id) DO NOTHING");
  });

  it("fails for a registered tenant whose schema is gone, before it makes anything", async () => {
    const { db, statements } = recordingDb([], [{ schema: SCHEMA_A, there: false }]);

    await expect(provisionTenantSchema(db, TENANT_A, NOW, new RecordingLogger(), dirs())).rejects.toThrow(`The schema ${SCHEMA_A} of a registered tenant is gone`);
    expect(statements.filter(({ sql }) => /^(CREATE|INSERT)/.test(sql))).toEqual([]);
  });

  it("stops when an applied file was changed afterwards", async () => {
    const { db } = recordingDb([{ version: "001_first.sql", checksum: "something else" }]);

    await expect(provisionTenantSchema(db, TENANT_A, NOW, new RecordingLogger(), dirs())).rejects.toThrow(`Migration 001_first.sql of schema ${SCHEMA_A} was changed after it was applied`);
  });

  it("refuses an id that is no UUID before it sends a single statement", async () => {
    const { db, statements } = recordingDb();

    await expect(provisionTenantSchema(db, "acme", NOW, new RecordingLogger(), dirs())).rejects.toThrow("UUID");
    expect(statements).toEqual([]);
  });

  it("logs each file it applied, with the schema", async () => {
    const logger = new RecordingLogger();
    await provisionTenantSchema(recordingDb().db, TENANT_A, NOW, logger, dirs());

    expect(logger.lines.map((line) => line.fields)).toEqual([
      { migration: "001_first.sql", schema: SCHEMA_A },
      { migration: "002_second.sql", schema: SCHEMA_A },
    ]);
  });
});
