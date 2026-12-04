import type pg from "pg";
import { TenantNotReady } from "../../usecases/errors.js";
import { quoteIdentifier, tenantSchemaName } from "./migrate.js";

/**
 * The one function that picks a tenant's schema for requests, consumers and jobs (the migrations name theirs in
 * migrate.ts). Call it first inside the work's transaction. It
 * 1. refuses an id that is no UUID before any statement runs, so a crafted value never reaches SQL;
 * 2. throws TenantNotReady when shared.tenant_registry does not list the tenant (its TenantCreated is not handled yet);
 * 3. puts the tenant's schema alone on the search path, for this transaction only.
 * The tenant tables are then named without a schema and the shared ones with "shared.". A schema name cannot be a
 * parameter, so it is quoted; it comes from the checked UUID only, and the registry's constraints demand the same form.
 */
export async function useTenantSchema(db: Pick<pg.PoolClient, "query">, tenantId: string): Promise<string> {
  const schema = tenantSchemaName(tenantId);
  const id = tenantId.toLowerCase();
  const { rows } = await db.query("SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", [id]);
  if (rows.length === 0) throw new TenantNotReady(id);
  await db.query("SELECT set_config('search_path', $1, true)", [quoteIdentifier(schema)]);
  return schema;
}
