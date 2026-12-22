import pg from "pg";
import type { Logger, Store, TenantRepositories, TenantTransactionOptions } from "../../usecases/ports.js";
import { provisionTenantSchema, tenantSchemaName } from "./migrate.js";
import { entryRepository, inboxRepository, purgeInbox } from "./postgres-repositories.js";
import { useTenantSchema } from "./tenant-scope.js";
import { inTransaction, withClient } from "./with-client.js";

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
    return withClient(this.pool, (client) =>
      inTransaction(client, async () => {
        // TenantCreated makes its schema in the same transaction as its entry, so a rollback leaves no empty schema.
        if (options.provisionAt !== undefined) await provisionTenantSchema(client, tenantId, options.provisionAt, this.logger);
        await useTenantSchema(client, tenantId);
        return work({ inbox: inboxRepository(client), entries: entryRepository(client, tenantId) });
      }),
    );
  }

  purgeInbox(olderThan: Date): Promise<number> {
    return purgeInbox(this.pool, olderThan);
  }
}

/**
 * A connection that cannot be had within 3 s fails the request instead of queueing it forever, and so does a statement
 * after `statementTimeoutMs`, waits for a lock included. The server ends both, and a transaction nobody goes on with
 * for twice as long, so neither holds one of the few connections for good.
 */
export function createPool(connectionString: string, max: number, statementTimeoutMs = 5000): pg.Pool {
  return new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30_000,
    statement_timeout: statementTimeoutMs,
    idle_in_transaction_session_timeout: 2 * statementTimeoutMs,
  });
}
