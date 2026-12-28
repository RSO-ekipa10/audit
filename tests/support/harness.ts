import { Writable } from "node:stream";
import type { JWTVerifyGetKey } from "jose";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { parseReceivedEvent } from "../../src/domain/envelope.js";
import type { ReceivedEvent } from "../../src/domain/envelope.js";
import { createLogger } from "../../src/logger.js";
import { createUseCases } from "../../src/usecases/application.js";
import type { UseCaseOptions } from "../../src/usecases/application.js";
import { NotFound, TenantNotReady, ValidationFailed } from "../../src/usecases/errors.js";
import type { Clock, Logger, UseCaseDeps } from "../../src/usecases/ports.js";
import { recordEventHandler } from "../../src/usecases/record-event.js";
import { buildApp } from "../../src/web/app.js";
import type { WebDeps } from "../../src/web/app.js";
import { authenticate, requireAuth, requireTenantAdmin } from "../../src/web/auth.js";
import type { AuthOptions } from "../../src/web/auth.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./tokens.js";

export const TENANT_A = "018f3c1e-7a00-7000-8000-0000000000aa";
export const TENANT_B = "018f3c1e-7a00-7000-8000-0000000000bb";
export const MARKET_ID = "018f3c1e-7a00-7000-8000-0000000000c1";
export const EVENT_TIME = new Date("2026-11-01T10:00:00.000Z");

/** Event id number n, shaped like the publishers' UUIDv7. */
export const eventId = (n: number): string => `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`;

/** A CloudEvent as a publisher sends it, i.e. the parsed body of a NATS message; `overrides` replace attributes. */
export function cloudEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    specversion: "1.0",
    id: eventId(1),
    type: "si.chance.markets.MarketOpened.v1",
    source: "/chance/markets",
    subject: `market/${MARKET_ID}`,
    time: EVENT_TIME.toISOString(),
    datacontenttype: "application/json",
    tenantid: TENANT_A,
    correlationid: "corr-1",
    causationid: "req-1",
    data: { marketId: MARKET_ID, question: "Will it snow?", version: 1 },
    ...overrides,
  };
}

/** The first event of every tenant. */
export const tenantCreated = (tenantId: string, n = 1): Record<string, unknown> =>
  cloudEvent({ id: eventId(n), type: "si.chance.tenants.TenantCreated.v1", source: "/chance/tenants", subject: `tenant/${tenantId}`, tenantid: tenantId, data: { tenantId, name: "Acme" } });

function parseOrFail(envelope: Record<string, unknown>): ReceivedEvent {
  const event = parseReceivedEvent(envelope);
  if (event === null) throw new Error("The parser refused a test event");
  return event;
}

/** cloudEvent(overrides) after the parser; a refusal fails the test. */
export const receivedEvent = (overrides: Record<string, unknown> = {}): ReceivedEvent => parseOrFail(cloudEvent(overrides));

/** A clock that stands still until a test moves it. */
export class TestClock implements Clock {
  constructor(private current = EVENT_TIME) {}
  now(): Date {
    return new Date(this.current);
  }
  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** Keeps every log call, so a test can look at what was logged. */
export class RecordingLogger implements Logger {
  readonly lines: Array<{ level: string; fields: object; message: string | undefined }> = [];
  info(fields: object, message?: string): void {
    this.lines.push({ level: "info", fields, message });
  }
  warn(fields: object, message?: string): void {
    this.lines.push({ level: "warn", fields, message });
  }
  error(fields: object, message?: string): void {
    this.lines.push({ level: "error", fields, message });
  }
}

/** The use cases over the in-memory store, a test clock and a recording logger, without a web application. */
export function createCore(options: UseCaseOptions = {}) {
  const store = new MemoryStore();
  const clock = new TestClock();
  const events = new RecordingLogger();
  const deps: UseCaseDeps = { store, clock, logger: events };
  const handler = recordEventHandler(deps, "audit-test");
  return {
    store,
    clock,
    events,
    deps,
    useCases: createUseCases(deps, options),
    /** What a broker message turns into: the consumer's handling of a whole CloudEvent (see cloudEvent). */
    record: (envelope: Record<string, unknown>): Promise<void> => handler(parseOrFail(envelope)),
  };
}

/** For the tests of anything else: on a busy machine the test itself makes the event loop lag. */
export const NEVER_BUSY = { maxEventLoopDelayMs: Number.POSITIVE_INFINITY };

/**
 * The web application over the in-memory store, with real JWT verification against a local key. With `probes`, routes
 * that exist only in tests exercise the guards and the error mapping apart from what the audit routes do with them.
 * It records metrics and traces only when given `metrics` and `tracing`, and takes `load` and `isUnavailable` as main
 * hands them over. It logs at `info` unless given a `logLevel`.
 */
export async function createHarness(options: { probes?: boolean; pingFails?: boolean; verifyMaxEntries?: number; refusedConsumers?: string[]; logLevel?: string } & Pick<WebDeps, "metrics" | "tracing" | "load" | "isUnavailable"> = {}) {
  const { store, clock, events, deps, useCases, record } = createCore({ verifyMaxEntries: options.verifyMaxEntries });
  const keys = await createTestKeys();
  const logLines: string[] = [];
  // The key resolver can be made to fail like a JWKS download that does not work (see failKeys).
  let keyFailure: unknown = null;
  const getKey: JWTVerifyGetKey = async (header, token) => {
    if (keyFailure !== null) throw keyFailure as Error;
    return await keys.getKey(header, token);
  };
  let draining = false;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const auth: AuthOptions = { issuer: ISSUER, audience: AUDIENCE, getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" };
  const app = buildApp({
    logger: createLogger(options.logLevel ?? "info", "test", sink),
    auth,
    health: { ping: () => (options.pingFails ? Promise.reject(new Error("database is down")) : store.ping()), isDraining: () => draining, refusedConsumers: () => options.refusedConsumers ?? [] },
    useCases,
    metrics: options.metrics,
    tracing: options.tracing,
    load: { ...NEVER_BUSY, ...options.load },
    isUnavailable: options.isUnavailable,
  });
  if (options.probes) {
    const onRequest = authenticate(auth);
    app.get("/_probe/whoami", { onRequest }, (request) => ({ userId: requireAuth(request).userId }));
    app.get("/_probe/tenant-admin", { onRequest }, (request) => ({ tenantId: requireTenantAdmin(request) }));
    app.get("/_probe/not-ready", { onRequest }, () => {
      throw new TenantNotReady(TENANT_A);
    });
    app.get("/_probe/not-found", { onRequest }, () => {
      throw new NotFound("entry_not_found", "No such entry");
    });
    app.get("/_probe/invalid", { onRequest }, () => {
      throw new ValidationFailed([{ field: "limit", message: "must be at most 100" }]);
    });
    app.get("/_probe/boom", { onRequest }, () => {
      throw new Error("something unexpected");
    });
  }
  await app.ready();

  /** Authorization header with a token of the given claims. */
  async function bearer(tokenOptions?: Parameters<typeof keys.sign>[0]) {
    return { authorization: `Bearer ${await keys.sign(tokenOptions)}` };
  }

  return {
    app,
    store,
    clock,
    deps,
    useCases,
    /** What the use cases logged. */
    events,
    record,
    keys,
    logLines,
    bearer,
    /** From now on the key resolver rejects with this error; null makes it work again. */
    failKeys: (error: unknown): void => {
      keyFailure = error;
    },
    /** Acts as if the process got SIGTERM and is in the drain delay (or runs normally again). */
    setDraining: (value: boolean): void => {
      draining = value;
    },
  };
}
