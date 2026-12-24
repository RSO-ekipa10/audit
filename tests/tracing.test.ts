import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleDelivery } from "../src/adapters/events/delivery.js";
import { startTracing } from "../src/adapters/tracing/tracing.js";
import type { Tracing } from "../src/adapters/tracing/tracing.js";
import { verifyChain } from "../src/domain/hash-chain.js";
import { createLogger } from "../src/logger.js";
import { recordEventHandler } from "../src/usecases/record-event.js";
import { tenantOfRequest } from "../src/web/auth.js";
import { MARKET_ID, RecordingLogger, TENANT_A, cloudEvent, createCore, createHarness, eventId, tenantCreated } from "./support/harness.js";
import { startTraceStore } from "./support/traces.js";

// The traces of the application and of the consumed events, wired the way src/main.ts wires them. Spans are read where
// they arrive; those of the database are for tests/integration.

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const PUBLISHER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${PUBLISHER}-01`;

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "audit", version: "test", endpoint: store.url, tenantOf: tenantOfRequest, logger: new RecordingLogger() });
});
afterEach(async () => {
  await tracing.stop();
  await store.close();
});

describe("the traces of the API", () => {
  it("name the tenant of the checked token, and hold nothing that the caller wrote", async () => {
    const h = await createHarness({ tracing });
    await h.record(tenantCreated(TENANT_A));
    const admin = await h.bearer({ roles: ["tenant-admin"], organization: [TENANT_A] });
    const query = "actor=private-user&subject=private-subject&correlationId=private-id";

    await h.app.inject({ method: "GET", url: `/v1/audit?${query}`, headers: { ...admin, traceparent: TRACEPARENT, "x-correlation-id": "private-correlation" } });
    await h.app.inject({ method: "GET", url: "/v1/audit/verify", headers: admin });
    await h.app.inject({ method: "GET", url: "/v1/audit?limit=private-limit", headers: { authorization: "Bearer private-token" } });
    await h.app.inject({ method: "GET", url: `/private-path?${query}` });
    await h.app.inject({ method: "GET", url: "/health/live" });
    await tracing.stop();

    expect(store.spans().map(({ name, attributes }) => [name, attributes["http.response.status_code"], attributes["tenant.id"]])).toEqual([
      ["GET /v1/audit", 200, TENANT_A],
      ["GET /v1/audit/verify", 200, TENANT_A],
      ["GET /v1/audit", 401, undefined],
      ["GET", 404, undefined],
    ]);
    expect(store.spans()[0]).toMatchObject({ kind: "server", traceId: TRACE, parentSpanId: PUBLISHER });
    for (const secret of ["private", "Bearer", admin.authorization.slice("Bearer ".length, 40)]) expect(store.raw()).not.toContain(secret);
  });
});

describe("the traces of the events", () => {
  /** Handles messages like the consumer of MARKETS, with the log in memory; `lines` is what was logged. */
  function consumer() {
    const core = createCore();
    const lines: Record<string, unknown>[] = [];
    const sink = new Writable({ write: (chunk: Buffer, _encoding, done) => (lines.push(JSON.parse(chunk.toString("utf8")) as Record<string, unknown>), done()) });
    const logger = createLogger("info", "test", sink);
    const handler = recordEventHandler({ ...core.deps, logger }, "audit-markets");
    const handle = (body: string, traceparent: string | null = TRACEPARENT) => {
      const settled = { ack: () => undefined, nak: () => undefined, term: () => undefined };
      const data = new TextEncoder().encode(body);
      return handleDelivery({ data, subject: `chance.markets.MarketOpened.${TENANT_A}`, traceparent, deliveryCount: 1, ...settled }, handler, logger);
    };
    return { ...core, lines, handle };
  }
  const opened = (n: number) => JSON.stringify(cloudEvent({ id: eventId(n), data: { marketId: MARKET_ID, adminId: "private-admin", title: "private-title" } }));

  it("have a span for each delivery, failed while the event waits for its tenant or when it is none, and each log line names it", async () => {
    const { record, handle, lines } = consumer();

    expect(await handle(opened(2))).toBe("retry");
    await record(tenantCreated(TENANT_A));
    expect(await handle(opened(2))).toBe("acked");
    expect(await handle(opened(2))).toBe("acked");
    expect(await handle("private-text")).toBe("dropped");
    await tracing.stop();

    const type = "si.chance.markets.MarketOpened.v1";
    const spans = store.spans();
    expect(spans.map(({ name, failed, attributes }) => [name, failed, attributes["error.type"], attributes["messaging.message.id"]])).toEqual([
      [`process ${type}`, true, "tenant_not_ready", eventId(2)],
      [`process ${type}`, false, undefined, eventId(2)],
      [`process ${type}`, false, undefined, eventId(2)],
      ["process", true, "not_an_event", undefined],
    ]);
    for (const span of spans) expect(span).toMatchObject({ kind: "consumer", traceId: TRACE, parentSpanId: PUBLISHER });
    expect(lines.map(({ msg, trace_id, span_id }) => [msg, trace_id, span_id])).toEqual([
      ["The tenant of a consumed event has no log yet; it comes again", TRACE, spans[0]?.spanId],
      ["Recorded an event", TRACE, spans[1]?.spanId],
      ["This consumer handled an event with this id before; acknowledged without a new entry", TRACE, spans[2]?.spanId],
      ["A consumed message is no JSON; dropping it", TRACE, spans[3]?.spanId],
    ]);
    expect(store.raw()).not.toContain("private");
  });

  it("leave no mark in the log: an entry and its hash are the same with a trace and without one", async () => {
    const [traced, untraced] = [consumer(), consumer()];
    for (const { record, handle } of [traced, untraced]) {
      await record(tenantCreated(TENANT_A));
      expect(await handle(opened(2), handle === traced.handle ? TRACEPARENT : null)).toBe("acked");
    }
    await tracing.stop();

    const [entries, others] = await Promise.all([traced, untraced].map(async ({ useCases }) => (await useCases.listEntries(TENANT_A, {})).items));
    expect(entries).toEqual(others);
    expect(JSON.stringify(entries)).not.toContain(TRACE);
    expect(verifyChain([...(entries ?? [])].reverse())).toEqual({ valid: true, entries: 2, brokenAtSeq: null });
    expect(store.spans()).toHaveLength(1);
  });
});
