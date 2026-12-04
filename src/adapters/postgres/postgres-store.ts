import pg from "pg";
import type { Logger, Store, TenantRepositories, TenantTransactionOptions } from "../../usecases/ports.js";
import { provisionTenantSchema, tenantSchemaName } from "./migrate.js";
import { entryRepository, inboxRepository } from "./postgres-repositories.js";
import { useTenantSchema } from "./tenant-scope.js";

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * The service's own PostgreSQL database. Schemas and tables come from migrations/ (migrate.ts); a tenant's schema is
 * picked by useTenantSchema, called here and nowhere else.
 */
export class PostgresStore implements Store {
  constructor(
    private readonly pool: pg.Pool,
    private readonly logger: Logger = quiet,
  ) {}

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async tenantTransaction<T>(tenantId: string, work: (repositories: TenantRepositories) => Promise<T>, options: TenantTransactionOptions = {}): Promise<T> {
    // A crafted id is refused before it costs a connection; useTenantSchema checks it again.
    tenantSchemaName(tenantId);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // TenantCreated makes its schema in the same transaction as its entry, so a rollback leaves no empty schema.
      if (options.provisionAt !== undefined) await provisionTenantSchema(client, tenantId, options.provisionAt, this.logger);
      await useTenantSchema(client, tenantId);
      const result = await work({ inbox: inboxRepository(client), entries: entryRepository(client, tenantId) });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // A failed rollback must not hide why the work failed.
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

/** Short connect timeout: a request waiting for the database fails fast instead of hanging. */
export const createPool = (connectionString: string, max: number): pg.Pool => new pg.Pool({ connectionString, max, connectionTimeoutMillis: 3000, idleTimeoutMillis: 30_000 });
