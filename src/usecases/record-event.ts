import { buildEntry } from "../domain/audit-entry.js";
import { isTenantCreated } from "../domain/envelope.js";
import { CONSUMED_STREAMS } from "../domain/streams.js";
import type { ConsumedStream } from "../domain/streams.js";
import type { ConsumedEventHandler, UseCaseDeps } from "./ports.js";

// The one use case that writes: an event becomes an entry. The inbox row, a new tenant's schema and the entry commit
// together or not at all, and the message is acknowledged only after the commit (adapters/events/delivery.ts).

/**
 * The handler of one durable consumer, `consumer` being its inbox name. A redelivery finds its inbox row and changes
 * nothing, also when its tenant has left since: a TenantCreated read again would begin a new, empty log, and any other
 * event would wait for a log that never comes. An event of a tenant without a schema throws TenantNotReady, which rolls the inbox row back too, so the
 * broker delivers it again after the tenant's TenantCreated. Only with `provisionTenants` (the TENANTS stream) does
 * TenantCreated create the schema; on any other stream it is an ordinary event, so no other publisher can make audit
 * create logs for tenants that do not exist.
 */
export function recordEventHandler(deps: UseCaseDeps, consumer: string, options: { provisionTenants?: boolean } = {}): ConsumedEventHandler {
  const provisionTenants = options.provisionTenants ?? true;
  return async (event) => {
    const now = deps.clock.now();
    // With the id of the request behind it, so one search finds that request in every service's log.
    const about = { eventId: event.id, eventType: event.type, tenantId: event.tenantId, consumer, ...(event.correlationId !== null && { correlationId: event.correlationId }) };
    const handledBefore = () => deps.logger.info(about, "This consumer handled an event with this id before; acknowledged without a new entry");
    if (await deps.store.wasProcessed(consumer, event.id)) return handledBefore();
    await deps.store.tenantTransaction(
      event.tenantId,
      async ({ inbox, entries }) => {
        // Again, now that it counts: the same event may be in work twice.
        if (!(await inbox.markProcessed(consumer, { id: event.id, type: event.type }, now))) return handledBefore();
        const entry = await entries.append((head) => buildEntry(event, now, head));
        // Another stream delivered the same id first: the log keeps one entry per event id.
        if (entry === null) {
          deps.logger.warn(about, "An event with this id is in the log already; not recorded again");
          return;
        }
        deps.logger.info({ ...about, seq: entry.seq }, "Recorded an event");
      },
      provisionTenants && isTenantCreated(event) ? { provisionAt: now } : {},
    );
  };
}

export interface StreamHandler {
  stream: ConsumedStream;
  handler: ConsumedEventHandler;
}

/** A handler per consumed stream, each under its own consumer name; only TENANTS provisions tenants. */
export const streamHandlers = (deps: UseCaseDeps): StreamHandler[] =>
  CONSUMED_STREAMS.map((stream) => ({ stream, handler: recordEventHandler(deps, stream.consumer, { provisionTenants: stream.stream === "TENANTS" }) }));
