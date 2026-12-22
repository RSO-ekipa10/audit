import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore } from "../../src/adapters/postgres/postgres-store.js";
import { useTenantSchema } from "../../src/adapters/postgres/tenant-scope.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { TENANT_A } from "../support/harness.js";

// The SQL runs against PostgreSQL in tests/integration. Here a connection that only records shows that the schema is
// picked in one place, after the id was checked.

function recordingClient(registered: string[] = []) {
  const statements: { sql: string; values: unknown[] | undefined }[] = [];
  const client = {
    query: (sql: string, values?: unknown[]) => {
      statements.push({ sql, values });
      const known = sql.startsWith("SELECT 1 FROM shared.tenant_registry") && registered.includes(String(values?.[0]));
      return Promise.resolve({ rows: known ? [{}] : [], rowCount: known ? 1 : 0 });
    },
  };
  return { db: client as unknown as pg.PoolClient, statements };
}

const SCHEMA = tenantSchemaName(TENANT_A);

describe("picking a tenant's schema", () => {
  it("puts the quoted schema of a registered tenant alone on the transaction's search path", async () => {
    const { db, statements } = recordingClient([TENANT_A]);

    await expect(useTenantSchema(db, TENANT_A.toUpperCase())).resolves.toBe(SCHEMA);

    expect(statements).toEqual([
      { sql: "SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", values: [TENANT_A] },
      { sql: "SELECT set_config('search_path', $1, true)", values: [`"${SCHEMA}"`] },
    ]);
  });

  it.each(["", "acme", `${TENANT_A}; DROP SCHEMA shared`, 'x"; --', SCHEMA, `${TENANT_A}\n`])("refuses %j before any statement", async (value) => {
    const { db, statements } = recordingClient();
    await expect(useTenantSchema(db, value)).rejects.toThrow("UUID");
    expect(statements).toEqual([]);
  });

  it("costs no connection for an id that is none: the store refuses it before it asks the pool", async () => {
    const connect = vi.fn(() => Promise.reject(new Error("a connection was taken")));
    await expect(new PostgresStore({ connect } as unknown as pg.Pool).tenantTransaction("acme", () => Promise.resolve())).rejects.toThrow("UUID");
    expect(connect).not.toHaveBeenCalled();
  });

  it("throws TenantNotReady for a tenant without a schema and leaves the search path alone", async () => {
    const { db, statements } = recordingClient();
    await expect(useTenantSchema(db, TENANT_A)).rejects.toBeInstanceOf(TenantNotReady);
    expect(statements.map(({ sql }) => sql)).toEqual(["SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1"]);
  });

  it("is, with the migrations, the only code in src that sets a search path", () => {
    const src = fileURLToPath(new URL("../../src/", import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
    const setting = files.filter((file) => readFileSync(join(src, file), "utf8").includes("'search_path'"));
    expect(setting.map((file) => file.replaceAll("\\", "/")).sort()).toEqual(["adapters/postgres/migrate.ts", "adapters/postgres/tenant-scope.ts"]);
  });
});
