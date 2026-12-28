import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import { isUuid } from "../../domain/envelope.js";
import type { Logger } from "../../usecases/ports.js";
import { inTransaction, transactionLeftOpen, withClient } from "./with-client.js";

// Whoever migrates takes this advisory lock, so a start and a new tenant never migrate at the same time. Advisory keys
// share one space per database; this service numbers its keys from 726001.
const MIGRATION_LOCK_KEY = 726_001;
/**
 * How long a file waits for a table that the version before still works with. An ALTER TABLE that waits lets nobody else
 * at the table either, so it gives up long before their statements do; the start tries again a little later.
 */
const LOCK_WAIT_MS = 2000;
const MIGRATION_FILE = /^(\d{3,})_[a-z0-9_]+\.sql$/;

export interface MigrationDirectories {
  /** SQL of the shared schema, which names its tables "shared.". */
  shared: URL;
  /** SQL of one tenant schema, run with that schema alone on the search path, so it names no schema. */
  tenant: URL;
}

/** migrations/ beside src/ (and beside dist/ in the image). */
export const MIGRATIONS_DIRS: MigrationDirectories = {
  shared: new URL("../../../migrations/shared/", import.meta.url),
  tenant: new URL("../../../migrations/tenant/", import.meta.url),
};

/** A pool or a client: whatever runs a query. A function taking one opens no transaction unless it says so. */
type Db = Pick<pg.PoolClient, "query">;

export interface MigrationReport {
  /** Applied to the shared schema in this run. */
  shared: string[];
  /** Applied in this run, by tenant schema; a schema that needed nothing is not listed. */
  tenants: Record<string, string[]>;
}

export interface MigrationFile {
  version: string;
  sql: string;
  checksum: string;
}

/** "tenant_" and the id's 32 hex digits: the one place that turns a tenant id into a schema name. */
export function tenantSchemaName(tenantId: string): string {
  if (!isUuid(tenantId)) throw new Error("A tenant id must be a UUID");
  return `tenant_${tenantId.toLowerCase().replaceAll("-", "")}`;
}

/** An identifier in double quotes, for the places where SQL takes no parameter. */
export const quoteIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The NNN_name.sql files of a folder, in order, each with its checksum. */
export async function readMigrationFiles(directory: URL): Promise<MigrationFile[]> {
  const names = (await readdir(directory)).filter((name) => MIGRATION_FILE.test(name)).sort();
  return Promise.all(
    names.map(async (version) => {
      const sql = await readFile(new URL(version, directory), "utf8");
      return { version, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    }),
  );
}

interface Target {
  schema: string;
  /** Tenant files run with the schema alone on the search path. */
  tenant: boolean;
  /** Each file in a transaction of its own; otherwise the caller's open transaction takes them all. */
  ownTransactions: boolean;
  /** Whether a schema that is not there is made; if not, that is an error. */
  create: boolean;
}

/**
 * Applies the files a schema has not recorded yet, in order, recording each in that schema's own schema_migrations
 * with its checksum. A recorded file whose text changed stops everything: an applied migration is never edited, a new
 * file follows instead.
 */
async function applyPending(db: Db, target: Target, files: readonly MigrationFile[], logger: Logger): Promise<string[]> {
  const schema = quoteIdentifier(target.schema);
  const table = `${schema}.schema_migrations`;
  if (target.create) {
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await db.query(`CREATE TABLE IF NOT EXISTS ${table} (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  }
  const { rows } = await db.query<{ version: string; checksum: string }>(`SELECT version, checksum FROM ${table}`);
  const recorded = new Map(rows.map(({ version, checksum }) => [version, checksum]));

  const applied: string[] = [];
  for (const file of files) {
    const before = recorded.get(file.version);
    if (before === file.checksum) continue;
    if (before !== undefined) throw new Error(`Migration ${file.version} of schema ${target.schema} was changed after it was applied`);
    const apply = async (): Promise<void> => {
      if (target.tenant) await withSearchPath(db, schema, () => db.query(file.sql));
      else await db.query(file.sql);
      await db.query(`INSERT INTO ${table} (version, checksum) VALUES ($1, $2)`, [file.version, file.checksum]);
    };
    const alone = async (): Promise<void> => {
      await db.query(`SET LOCAL lock_timeout = ${LOCK_WAIT_MS}`);
      await apply();
    };
    await (target.ownTransactions ? inTransaction(db, alone) : apply());
    applied.push(file.version);
    logger.info({ migration: file.version, schema: target.schema }, "Applied a migration");
  }
  return applied;
}

/**
 * Runs `work` with only `schema` on the search path, then puts the path back as it was. The setting is local to the
 * transaction either way; restoring it matters when the caller's own statements follow in the same transaction.
 */
async function withSearchPath(db: Db, schema: string, work: () => Promise<unknown>): Promise<void> {
  const { rows } = await db.query<{ path: string }>("SELECT current_setting('search_path') AS path");
  await db.query("SELECT set_config('search_path', $1, true)", [schema]);
  await work();
  if (rows[0] !== undefined) await db.query("SELECT set_config('search_path', $1, true)", [rows[0].path]);
}

/** The schema of every registered tenant, or only this one, and whether it is there with the record of its migrations. */
async function listTenantSchemas(db: Db, only: string | null = null): Promise<{ schema: string; there: boolean }[]> {
  const { rows } = await db.query<{ schema: string; there: boolean }>(
    `SELECT schema_name AS schema, to_regclass(quote_ident(schema_name) || '.schema_migrations') IS NOT NULL AS there
       FROM shared.tenant_registry WHERE $1::text IS NULL OR schema_name = $1 ORDER BY schema_name`,
    [only],
  );
  return rows;
}

/**
 * At start and a few times after it (schema-recheck.ts): the shared files, then the tenant files for every registered
 * tenant, all under the one lock. Instances that start together take turns; the ones after the first find nothing left
 * to do. A registered tenant whose schema is gone is left alone: an empty log would verify as valid, as if nothing had
 * ever happened there. What fails for one tenant fails the run, but only after all others have had their turn. An
 * aborted `signal` ends it after the tenant it is at.
 */
export async function runMigrations(pool: pg.Pool, logger: Logger, directories: MigrationDirectories = MIGRATIONS_DIRS, signal?: AbortSignal): Promise<MigrationReport> {
  const [sharedFiles, tenantFiles] = await Promise.all([readMigrationFiles(directories.shared), readMigrationFiles(directories.tenant)]);
  return withClient(pool, async (client) => {
    const report: MigrationReport = { shared: [], tenants: {} };
    const failures: unknown[] = [];
    try {
      await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      report.shared = await applyPending(client, { schema: "shared", tenant: false, ownTransactions: true, create: true }, sharedFiles, logger);
      for (const { schema, there } of await listTenantSchemas(client)) {
        if (signal?.aborted) break;
        if (!there) {
          logger.error({ needsPerson: true, schema }, "The schema of a registered tenant is gone or incomplete; it has to be restored");
          continue;
        }
        try {
          const applied = await applyPending(client, { schema, tenant: true, ownTransactions: true, create: false }, tenantFiles, logger);
          if (applied.length > 0) report.tenants[schema] = applied;
        } catch (error) {
          logger.warn({ err: error, schema }, "A tenant's schema could not be migrated");
          failures.push(error);
          // The server may only be slow and still do this tenant's file: the next one's commit would take it along.
          if (transactionLeftOpen(client)) throw error;
          // Fails as well when it was not the tenant but the connection.
          await client.query("SELECT 1");
        }
      }
      if (failures.length > 0) throw failures[0];
    } finally {
      // Without a connection there is no lock either, and the error that ended the migrations is the one to report.
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => undefined);
    }
    return report;
  });
}

/**
 * A new tenant waits for the migration lock while a starting instance goes through the schema of every tenant. Under the
 * 60 s after which the broker delivers the event a second time (ACK_WAIT_MS).
 */
export const PROVISION_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * The same connection with another limit of pg's own for each statement: that one is the pool's, whatever the session
 * says. pg's types do not know that a query may bring its own.
 */
function withQueryTimeout(db: Db, limitMs: number): Db {
  const query = (text: string, values: unknown[] = []) => {
    const limited = { text, values, query_timeout: limitMs };
    return db.query(limited);
  };
  return { query: query as Db["query"] };
}

/**
 * Gives the tenant a schema with every tenant file applied, and registers it; harmless to repeat. It runs inside the
 * caller's open transaction (the TenantCreated inbox records the event in the same one), so the lock ends with that
 * transaction and a rollback leaves no schema behind. The server's longer limit holds to the end of it as well.
 *
 * It fails for a registered tenant whose schema is gone, as the start leaves that one alone: TenantCreated can come again
 * for as long as its stream keeps it, and a new, empty log would hide the loss of the old one.
 */
export async function provisionTenantSchema(connection: Db, tenantId: string, now: Date, logger: Logger, directories: MigrationDirectories = MIGRATIONS_DIRS): Promise<string[]> {
  const schema = tenantSchemaName(tenantId);
  const files = await readMigrationFiles(directories.tenant);
  await connection.query(`SET LOCAL statement_timeout = ${PROVISION_STATEMENT_TIMEOUT_MS}`);
  const db = withQueryTimeout(connection, PROVISION_STATEMENT_TIMEOUT_MS + 1000);
  await db.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
  const [registered] = await listTenantSchemas(db, schema);
  if (registered?.there === false) throw new Error(`The schema ${schema} of a registered tenant is gone or incomplete; it has to be restored`);
  const applied = await applyPending(db, { schema, tenant: true, ownTransactions: false, create: true }, files, logger);
  await db.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id) DO NOTHING", [
    tenantId.toLowerCase(),
    schema,
    now,
  ]);
  return applied;
}

/** provisionTenantSchema in a transaction of its own: for the tests and for repairing one tenant by hand. */
export async function migrateTenantSchema(pool: pg.Pool, tenantId: string, now: Date, logger: Logger, directories: MigrationDirectories = MIGRATIONS_DIRS): Promise<string[]> {
  return withClient(pool, (client) => inTransaction(client, () => provisionTenantSchema(client, tenantId, now, logger, directories)));
}
