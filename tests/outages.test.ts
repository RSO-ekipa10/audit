import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as MigrateModule from "../src/adapters/postgres/migrate.js";
import type * as LoggerModule from "../src/logger.js";
import { CONSUMED_STREAMS } from "../src/domain/streams.js";
import { FakeNats } from "./support/fake-nats.js";
import { FakePostgres } from "./support/fake-postgres.js";
import { TENANT_A, cloudEvent, eventId, tenantCreated } from "./support/harness.js";
import { ownPorts } from "./support/ports.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./support/tokens.js";
import { startTraceStore } from "./support/traces.js";

// src/main.ts as it runs, while what it depends on fails: what the modules do is tested next to them, and here that the
// service really uses them, with the settings it was given. No Docker: the identity provider, the database and the
// broker are small servers of the tests, which can hang, go away and come back.

// The stand-in for the database holds no tables, so the migrations are left out; `failures` makes the next ones fail.
const migrations = vi.hoisted(() => ({ failures: 0, pools: [] as { options: object }[], signals: [] as (AbortSignal | undefined)[] }));
vi.mock("../src/adapters/postgres/migrate.js", async (original) => ({
  ...(await original<typeof MigrateModule>()),
  runMigrations: (pool: { options: object }, _logger: unknown, _directories: unknown, signal?: AbortSignal) => {
    migrations.pools.push(pool);
    migrations.signals.push(signal);
    if (migrations.failures === 0) return Promise.resolve({ shared: [], tenants: {} });
    migrations.failures -= 1;
    return Promise.reject(new Error("the database system is starting up"));
  },
}));

const log = vi.hoisted((): string[] => []);
vi.mock("../src/logger.js", async (original) => {
  const { createLogger } = await original<typeof LoggerModule>();
  return { createLogger: (_level: string, version: string) => createLogger("info", version, { write: (line) => void log.push(line) }) };
});

// A busy machine, not the service, decides how long these take; only a test that hangs gets this far.
const PATIENT = { timeout: 15_000, interval: 10 };
vi.setConfig({ testTimeout: 60_000 });

const EVERY_SETTING = ["DATABASE_URL", "DATABASE_POOL_MAX", "DATABASE_STATEMENT_TIMEOUT_MS", "NATS_URL", "STREAM_MAX_AGE_DAYS", "MAX_REQUESTS_IN_FLIGHT", "MAX_REQUESTS_IN_FLIGHT_PER_TENANT", "SHUTDOWN_DELAY_MS", "OTEL_EXPORTER_OTLP_ENDPOINT"];
const HOUR = 3_600_000;

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

describe("the running service while what it depends on fails", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  const exits: unknown[] = [];
  let keys: Awaited<ReturnType<typeof createTestKeys>>;
  let own: Awaited<ReturnType<typeof ownPorts>>;
  /** Who listens where. */
  const port = (name: "service" | "metrics" | "identity" | "database" | "broker") => own.ports[["service", "metrics", "identity", "database", "broker"].indexOf(name)] as number;

  beforeAll(async () => {
    [keys, own] = await Promise.all([createTestKeys(), ownPorts()]);
  });
  afterAll(() => own.release());
  beforeEach(() => {
    exits.length = 0;
    log.length = 0;
    migrations.pools.length = 0;
    migrations.signals.length = 0;
    migrations.failures = 0;
    vi.spyOn(process, "exit").mockImplementation((code) => {
      exits.push(code);
      return undefined as never;
    });
  });
  afterEach(async () => {
    // The service first: it still talks to the others.
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }, 2 * PATIENT.timeout);

  const eventually = (expectations: () => void | Promise<void>) => vi.waitFor(expectations, PATIENT);
  const logged = (text: string) => log.filter((line) => line.includes(text));

  /** The identity provider's key server; it publishes the test keys unless told otherwise. */
  async function keyServer(answer?: Answer) {
    let asked = 0;
    const publish: Answer = (_request, response) => {
      void keys.jwks().then((set) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(set)));
    };
    const server = createServer((request, response) => {
      asked += 1;
      (answer ?? publish)(request, response);
    });
    await new Promise<void>((resolve) => server.listen(port("identity"), "127.0.0.1", resolve));
    const goDown = async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    };
    cleanups.push(async () => (server.listening ? goDown() : undefined));
    return { url: `http://127.0.0.1:${port("identity")}/certs`, goDown, asked: () => asked };
  }

  async function database(condition: FakePostgres["condition"]) {
    const postgres = new FakePostgres(port("database"), condition);
    cleanups.push(() => postgres.down());
    return { postgres, url: await postgres.up() };
  }

  /** The broker with audit's four streams, not up yet. */
  function broker() {
    const nats = new FakeNats(port("broker"));
    CONSUMED_STREAMS.forEach(({ stream }) => nats.addStream(stream));
    cleanups.push(() => nats.down());
    return nats;
  }

  /** Imports main.ts, which starts the service; `stop` sends SIGTERM, and runs after the test unless the test did it. */
  async function start(settings: Record<string, string>) {
    const env = { APP_ENV: "local", MAX_EVENT_LOOP_DELAY_MS: "10000", PORT: String(port("service")), METRICS_PORT: String(port("metrics")), AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, ...settings };
    for (const name of EVERY_SETTING) vi.stubEnv(name, "");
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const signals = ["SIGTERM", "SIGINT"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const added = () => signals.flatMap((signal, index) => process.listeners(signal).filter((listener) => !before[index]?.includes(listener)));

    vi.resetModules();
    await import("../src/main.js");
    const base = `http://127.0.0.1:${port("service")}`;
    await eventually(async () => expect((await fetch(`${base}/health/startup`)).status).toBe(200));

    let stopping: Promise<void> | null = null;
    const stop = () =>
      (stopping ??= (async () => {
        process.emit("SIGTERM");
        await eventually(() => expect(exits).toEqual([0]));
        for (const listener of added()) signals.forEach((signal) => process.off(signal, listener));
      })());
    cleanups.push(stop);

    const token = await keys.sign({ roles: ["tenant-admin"], organization: [TENANT_A], expiresIn: 7200 });
    const ask = async (path: string) => {
      const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
      const body = (await response.json()) as { code?: string; detail?: string; items?: { eventId: string }[] };
      return { status: response.status, code: body.code, detail: body.detail, retryAfter: response.headers.get("retry-after"), events: body.items?.map((entry) => entry.eventId) };
    };
    const metrics = async () => (await fetch(`http://127.0.0.1:${port("metrics")}/metrics`)).text();
    return { ask, metrics, stop, listeners: () => added().length };
  }

  /** A token that passed the check: the tenant has no log in a service without events. */
  const VERIFIED = { status: 503, code: "tenant_not_ready" };

  it("goes on verifying tokens when the signing keys are due and the identity provider is gone, and says so in the log", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const identity = await keyServer();
    const { ask } = await start({ AUTH_JWKS_URL: identity.url });
    expect(await ask("/v1/audit")).toMatchObject(VERIFIED);

    await identity.goDown();
    vi.setSystemTime(Date.now() + 11 * 60_000);

    expect(await ask("/v1/audit")).toMatchObject(VERIFIED);
    await eventually(() => expect(logged("the last ones stand in")).toHaveLength(1));
    expect(identity.asked()).toBe(1);
  });

  it("gives up on an identity provider that hangs, with an answer that does not blame the token", async () => {
    const identity = await keyServer(() => undefined);
    const { ask } = await start({ AUTH_JWKS_URL: identity.url });

    expect(await ask("/v1/audit")).toMatchObject({ status: 503, code: "identity_provider_unavailable", retryAfter: "5" });
    expect(await ask("/health/ready")).toMatchObject({ status: 200 });
  });

  it("answers 503 while the database is silent or gone, refuses what is over the limit at once, and never a probe", async () => {
    const [identity, { postgres, url }] = [await keyServer(), await database("silent")];
    const { ask } = await start({ AUTH_JWKS_URL: identity.url, DATABASE_URL: url, MAX_REQUESTS_IN_FLIGHT: "2", MAX_REQUESTS_IN_FLIGHT_PER_TENANT: "2" });

    // Two get a place and wait 3 s for a connection. The third, whichever that is, hears at once that it is one too many.
    let waiting = 3;
    const answers = Array.from({ length: 3 }, () => ask("/v1/audit").finally(() => (waiting -= 1)));
    expect(await Promise.race(answers)).toMatchObject({ status: 503, code: "overloaded", retryAfter: "2" });
    expect(await ask("/health/live")).toMatchObject({ status: 200 });
    expect(waiting).toBe(2);
    const late = (await Promise.all(answers)).filter(({ code }) => code !== "overloaded");
    expect(late).toMatchObject(Array.from({ length: 2 }, () => ({ status: 503, code: "database_unavailable", retryAfter: "5" })));

    await postgres.down();
    expect(await ask("/v1/audit")).toMatchObject({ status: 503, code: "database_unavailable" });
    expect(await ask("/health/ready")).toMatchObject({ status: 503, code: "not_ready" });
    expect(await ask("/health/live")).toMatchObject({ status: 200 });
    expect(exits).toEqual([]);
  });

  it("gives up on a database that hangs, with the limits of DATABASE_*, and outlives the end of its idle connections", async () => {
    const [identity, { postgres, url }] = [await keyServer(), await database("well")];
    const { ask, metrics } = await start({ AUTH_JWKS_URL: identity.url, DATABASE_URL: url, DATABASE_POOL_MAX: "2", DATABASE_STATEMENT_TIMEOUT_MS: "1500" });
    expect(await ask("/health/ready")).toMatchObject({ status: 200 });
    // Told to the server at the start of each connection.
    expect(postgres.settings[0]).toMatchObject({ statement_timeout: "1500", idle_in_transaction_session_timeout: "10000" });

    postgres.condition = "hung";
    const answers = Array.from({ length: 4 }, () => ask("/v1/audit"));
    // Two hold the connections and two wait for one.
    await eventually(async () => expect(await metrics()).toMatch(/^db_pool_waiting_clients 2$/m));
    for (const answer of await Promise.all(answers)) expect(answer).toMatchObject({ status: 503, code: "database_unavailable" });

    postgres.condition = "well";
    await eventually(async () => expect(await ask("/health/ready")).toMatchObject({ status: 200 }));
    await postgres.down();
    await eventually(() => expect(logged("An idle database connection failed").length).toBeGreaterThan(0));
    expect(await ask("/health/live")).toMatchObject({ status: 200 });
    expect(exits).toEqual([]);
  });

  it("does not get ready while the broker refuses its consumers, but lives", async () => {
    const [identity, { url }, nats] = [await keyServer(), await database("well"), broker()];
    nats.creationError = { code: 400, err_code: 10_148, description: "consumer already exists" };
    const { ask } = await start({ AUTH_JWKS_URL: identity.url, DATABASE_URL: url, NATS_URL: await nats.up() });

    await eventually(async () => expect(await ask("/health/ready")).toMatchObject({ status: 503, code: "not_ready", detail: expect.stringContaining("audit-tenants") as string }));
    expect(await ask("/health/live")).toMatchObject({ status: 200 });
  });

  it("starts once the database is ready for the migrations, which have no time limit", async () => {
    migrations.failures = 1;
    const [identity, { url }] = [await keyServer(), await database("well")];
    const { ask } = await start({ AUTH_JWKS_URL: identity.url, DATABASE_URL: url });

    expect(await ask("/health/ready")).toMatchObject({ status: 200 });
    expect(migrations.pools).toHaveLength(2);
    for (const { options } of migrations.pools) {
      expect(options).not.toHaveProperty("statement_timeout");
      expect(options).not.toHaveProperty("query_timeout");
    }
  });

  it("looks through the schemas again half a minute after its start, on a connection with limits, and is done with it when it stops", async () => {
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const [identity, { url }] = [await keyServer(), await database("well")];
    const { stop } = await start({ AUTH_JWKS_URL: identity.url, DATABASE_URL: url });
    const [look] = timeouts.mock.calls.find(([, ms]) => ms === 30_000) ?? [];
    expect(migrations.signals).toEqual([undefined]);

    (look as () => void)();

    await eventually(() => expect(migrations.pools).toHaveLength(2));
    expect(migrations.pools[1]?.options).toMatchObject({ statement_timeout: 5000, query_timeout: 6000 });
    expect(migrations.signals[1]?.aborted).toBe(false);
    await stop();
    expect(migrations.signals[1]?.aborted).toBe(true);
  });

  it("forgets the handled events a day after the streams have, from the start on", async () => {
    const [identity, { postgres, url }] = [await keyServer(), await database("well")];
    await start({ AUTH_JWKS_URL: identity.url, DATABASE_URL: url, STREAM_MAX_AGE_DAYS: "10" });

    await eventually(() => expect(postgres.received).toContain("DELETE FROM shared.inbox"));
    const [olderThan = ""] = /\d{4}-\d\d-\d\dT[\d:.]+[+-]\d\d:\d\d/.exec(postgres.received) ?? [];
    expect(Math.abs(Date.now() - 11 * 24 * HOUR - new Date(olderThan).getTime())).toBeLessThan(HOUR);
  });

  it("serves the log without a broker, and records what waited there once it comes", async () => {
    const [identity, nats] = [await keyServer(), broker()];
    const { ask, stop } = await start({ AUTH_JWKS_URL: identity.url, NATS_URL: nats.url });
    await eventually(() => expect(logged("A consumer failed; trying again").length).toBeGreaterThan(0));
    expect(await ask("/v1/audit")).toMatchObject(VERIFIED);

    nats.publish("TENANTS", `chance.tenants.TenantCreated.${TENANT_A}`, tenantCreated(TENANT_A));
    nats.publish("MARKETS", `chance.markets.MarketOpened.${TENANT_A}`, cloudEvent({ id: eventId(2) }));
    await nats.up();
    await eventually(async () => expect(await ask("/v1/audit")).toMatchObject({ status: 200, events: [eventId(2), eventId(1)] }));

    await nats.down();
    expect(await ask("/v1/audit")).toMatchObject({ status: 200, events: [eventId(2), eventId(1)] });
    await stop();
  });

  it("sends the traces of requests, events and the inbox purge to OTEL_EXPORTER_OTLP_ENDPOINT, the last ones as it stops", async () => {
    const [identity, { url }, nats, traces] = [await keyServer(), await database("well"), broker(), await startTraceStore()];
    cleanups.push(() => traces.close());
    const { ask, stop } = await start({ AUTH_JWKS_URL: identity.url, DATABASE_URL: url, NATS_URL: await nats.up(), OTEL_EXPORTER_OTLP_ENDPOINT: traces.url, SERVICE_VERSION: "c0ffee" });
    const [trace, publisher] = ["0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331"];
    nats.publish("MARKETS", `chance.markets.MarketOpened.${TENANT_A}`, cloudEvent({ id: eventId(2) }), { traceparent: `00-${trace}-${publisher}-01` });
    await eventually(() => expect(nats.verdicts.length).toBeGreaterThan(0));
    await ask("/v1/audit");
    await stop();

    /** The first span of that name, and the names of those below it. */
    const work = (name: string) => {
      const span = traces.spans().find((one) => one.name === name);
      return { ...span, below: traces.spans().filter(({ parentSpanId }) => parentSpanId === span?.spanId).map((one) => one.name) };
    };
    expect(work("process si.chance.markets.MarketOpened.v1")).toMatchObject({ traceId: trace, parentSpanId: publisher, below: expect.arrayContaining(["pool.connect", "BEGIN"]) });
    // The signing keys, for the first token, then the database.
    expect(work("GET /v1/audit").below).toEqual(expect.arrayContaining(["GET 127.0.0.1", "pool.connect", "BEGIN"]));
    expect(work("inbox-purge")).toMatchObject({ parentSpanId: null, below: expect.arrayContaining(["DELETE shared.inbox"]) });
    expect(traces.resources()).toContainEqual(expect.objectContaining({ "service.name": "audit", "service.version": "c0ffee" }));
    expect(logged(trace).length).toBeGreaterThan(0);
  });

  it("goes on, and ends in time, while the store for its traces takes everything and says nothing", async () => {
    const [identity, nats, traces] = [await keyServer(), broker(), await startTraceStore()];
    cleanups.push(() => traces.close());
    traces.behave("hang");
    const { ask, stop } = await start({ AUTH_JWKS_URL: identity.url, NATS_URL: await nats.up(), OTEL_EXPORTER_OTLP_ENDPOINT: traces.url });
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    nats.publish("TENANTS", `chance.tenants.TenantCreated.${TENANT_A}`, tenantCreated(TENANT_A), { traceparent });
    await eventually(async () => expect(await ask("/v1/audit")).toMatchObject({ status: 200, events: [eventId(1)] }));

    const at = performance.now();
    await stop();
    expect(performance.now() - at).toBeLessThan(5000);
  });

  it("serves on after SIGTERM while readiness says no, ignores a second one, then lets go of everything and exits with 0", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const cleared = vi.spyOn(globalThis, "clearInterval");
    const [identity, { postgres, url }, nats] = [await keyServer(), await database("well"), broker()];
    const { ask, stop, listeners } = await start({ AUTH_JWKS_URL: identity.url, DATABASE_URL: url, NATS_URL: await nats.up(), SHUTDOWN_DELAY_MS: "4000" });
    expect(await ask("/health/ready")).toMatchObject({ status: 200 });
    await eventually(() => expect(logged("Consuming events")).toHaveLength(4));

    const stopped = stop();
    expect(await ask("/health/ready")).toMatchObject({ status: 503, code: "shutting_down" });
    expect(await ask("/health/live")).toMatchObject({ status: 200 });
    // Without a listener left, Node ends the process at the next signal.
    expect(listeners()).toBe(2);
    process.emit("SIGTERM");
    expect(exits).toEqual([]);
    await stopped;

    await expect(ask("/health/live")).rejects.toThrow("fetch failed");
    await eventually(() => expect({ database: postgres.open, broker: nats.open }).toEqual({ database: 0, broker: 0 }));
    const hourly = intervals.mock.results[intervals.mock.calls.findIndex(([, ms]) => ms === HOUR)]?.value as unknown;
    expect(hourly).toBeDefined();
    expect(cleared).toHaveBeenCalledWith(hourly);
  });
});
