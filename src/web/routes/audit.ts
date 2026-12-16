import type { FastifyInstance } from "fastify";
import type { AuditEntry } from "../../domain/audit-entry.js";
import type { UseCases } from "../../usecases/application.js";
import type { ListInput } from "../../usecases/list-entries.js";
import { requireTenantAdmin, tenantAdminHook } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { schemas } from "../schemas.js";

/** An entry as the API sends it (AuditEntry in contracts/openapi.yaml): camelCase names, times as ISO 8601 in UTC. */
export function entryJson(entry: AuditEntry) {
  const { occurredAt, recordedAt, ...rest } = entry;
  return { ...rest, occurredAt: occurredAt.toISOString(), recordedAt: recordedAt.toISOString() };
}

/**
 * The tenant admin's two endpoints, both reading; nothing here writes. The hooks run before the query is looked at: a
 * missing or wrong token is 401, another role or a token without a tenant 403, and only then can the input be a 400.
 * The tenant is always the token's, so no request reaches another tenant's log.
 */
export function registerAuditRoutes(app: FastifyInstance, useCases: UseCases, authenticateHook: RequestHook): void {
  const onRequest = [authenticateHook, tenantAdminHook];

  app.get<{ Querystring: ListInput }>("/v1/audit", { onRequest, schema: schemas.list }, async (request) => {
    const { items, nextCursor } = await useCases.listEntries(requireTenantAdmin(request), request.query);
    return { items: items.map(entryJson), nextCursor };
  });

  app.get("/v1/audit/verify", { onRequest, schema: schemas.verify }, (request) => useCases.verifyChain(requireTenantAdmin(request)));
}
