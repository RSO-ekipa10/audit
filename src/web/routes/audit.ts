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

  app.get<{ Querystring: { after?: number; hash?: string } }>("/v1/audit/verify", { onRequest, schema: schemas.verify }, async (request, reply) => {
    const { after: seq, hash } = request.query;
    const caller = new AbortController();
    // Of the answer, not of the request, whose "close" can come as soon as it has been read. Too late does no harm.
    reply.raw.once("close", () => caller.abort());
    // The schema lets neither come without the other.
    const after = seq === undefined || hash === undefined ? null : { seq, hash };
    const { next, ...result } = await useCases.verifyChain(requireTenantAdmin(request), { after, signal: caller.signal });
    return { ...result, next: next && { after: next.seq, hash: next.hash } };
  });
}
