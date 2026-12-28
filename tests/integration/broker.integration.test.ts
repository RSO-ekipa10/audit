import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { JetStreamManager } from "@nats-io/jetstream";
import { connect, headers } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { GenericContainer, Wait } from "testcontainers";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NatsEventConsumer } from "../../src/adapters/nats/nats-event-consumer.js";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { systemClock } from "../../src/adapters/system.js";
import { traceDatabase } from "../../src/adapters/tracing/database.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { AuditEntry } from "../../src/domain/audit-entry.js";
import { verifyChain } from "../../src/domain/hash-chain.js";
import { CONSUMED_STREAMS } from "../../src/domain/streams.js";
import type { ConsumedStream } from "../../src/domain/streams.js";
import { createUseCases } from "../../src/usecases/application.js";
import type { UseCaseDeps } from "../../src/usecases/ports.js";
import { streamHandlers } from "../../src/usecases/record-event.js";
import type { StreamHandler } from "../../src/usecases/record-event.js";
import { RecordingLogger, eventId } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";

// Needs a Docker daemon: "npm run test:integration". PostgreSQL 18 and NATS with JetStream run in containers, and the
// service's own store and consumers against them. The test plays the four publishers and, where it stops and starts the
// consumers, the service's restarts. One broker serves every test, so each uses a tenant of its own.

const NATS_IMAGE = "nats:2.15.2-alpine";
const MISSING_STREAM = "The stream of a consumer does not exist yet; trying again";
const tenant = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

let postgres: StartedPostgreSqlContainer;
let broker: StartedTestContainer;
let pool: pg.Pool;
let deps: UseCaseDeps;
let natsUrl: string;
let publisher: NatsConnection;
let manager: JetStreamManager;
const logger = new RecordingLogger();

beforeAll(async () => {
  [postgres, broker] = await Promise.all([
    new PostgreSqlContainer("postgres:18").withDatabase("audit").start(),
    new GenericContainer(NATS_IMAGE).withCommand(["--jetstream"]).withExposedPorts(4222).withWaitStrategy(Wait.forLogMessage(/Server is ready/)).start(),
  ]);
  pool = createPool(postgres.getConnectionUri(), 8);
  await runMigrations(pool, logger);
  deps = { store: new PostgresStore(pool, logger), clock: systemClock, logger };
  natsUrl = `nats://${broker.getHost()}:${broker.getMappedPort(4222)}`;
  publisher = await connect({ servers: natsUrl });
  manager = await jetstreamManager(publisher);
}, 240_000);

afterAll(async () => {
  await publisher?.drain();
  await pool?.end();
  await Promise.all([broker?.stop(), postgres?.stop()]);
});

/** The consumers as main.ts wires them, with short waits between attempts. */
function startConsumers(handlers: StreamHandler[] = streamHandlers(deps)): NatsEventConsumer {
  const specs = handlers.map(({ stream, handler }) => ({ stream: stream.stream, durable: stream.consumer, filterSubject: stream.subjects, handler }));
  const consumers = new NatsEventConsumer(natsUrl, logger, specs, { retryMs: 200, maxRetryMs: 500 });
  consumers.start();
  return consumers;
}

/** A Pod with its own connections to the database and the broker. Every event takes it a while, so the other gets some too. */
function startPod() {
  const handled = new Map(CONSUMED_STREAMS.map(({ consumer }) => [consumer, 0]));
  const ownPool = createPool(postgres.getConnectionUri(), 5);
  const handlers = streamHandlers({ ...deps, store: new PostgresStore(ownPool, logger) });
  const consumers = startConsumers(
    handlers.map(({ stream, handler }) => ({
      stream,
      handler: async (event) => {
        handled.set(stream.consumer, (handled.get(stream.consumer) ?? 0) + 1);
        await pause(20);
        await handler(event);
      },
    })),
  );
  return {
    /** Deliveries per durable consumer. */
    handled,
    stop: async () => {
      await consumers.stop();
      await ownPool.end();
    },
  };
}

/** Runs the work beside running consumers and stops them afterwards, as a shutdown does. */
async function whileConsuming(work: () => Promise<void>): Promise<void> {
  const consumers = startConsumers();
  try {
    await work();
  } finally {
    await consumers.stop();
  }
}

/** Asks again every 100 ms until the expectations hold: the consumers work in the background. */
const settles = <T>(expectations: () => Promise<T>, timeout = 30_000): Promise<T> => vi.waitFor(expectations, { timeout, interval: 100 });

const addStream = ({ stream, subjects }: ConsumedStream) => manager.streams.add({ name: stream, subjects: [subjects] });
const streamOf = (service: string): ConsumedStream => CONSUMED_STREAMS.find((stream) => stream.subjects === `chance.${service}.>`) as ConsumedStream;
const publishRaw = (subject: string, body: string, traceparent?: string) => {
  const sent = headers();
  if (traceparent !== undefined) sent.set("traceparent", traceparent);
  return jetstream(publisher).publish(subject, new TextEncoder().encode(body), { headers: sent });
};

/** Publishes `<Name>` of a service for a tenant, as that service would: a CloudEvent on chance.<service>.<Name>.<tenant>. */
function publish(service: string, name: string, tenantId: string, id: string, data: unknown, type = `si.chance.${service}.${name}.v1`, traceparent?: string) {
  const event = { specversion: "1.0", id, type, source: `/chance/${service}`, time: new Date().toISOString(), datacontenttype: "application/json", tenantid: tenantId, correlationid: "corr", causationid: "cause", data };
  return publishRaw(`chance.${service}.${name}.${tenantId}`, JSON.stringify(event), traceparent);
}
const publishTenantCreated = (tenantId: string, n: number) => publish("tenants", "TenantCreated", tenantId, eventId(n), { tenantId, name: "Acme" });

const useCases = () => createUseCases(deps);
/** The tenant's log, oldest first; rejects while the tenant has none. */
const logOf = async (tenantId: string): Promise<AuditEntry[]> => (await useCases().listEntries(tenantId, { limit: 100 })).items.reverse();
const logHas = (tenantId: string, entries: number) =>
  settles(async () => {
    const log = await logOf(tenantId);
    expect(log.map((entry) => entry.seq)).toEqual(Array.from({ length: entries }, (_, n) => n + 1));
    return log;
  });

/** Acknowledged after the commit: once the log is complete, nothing waits on these durable consumers. */
const nothingPending = (streams: readonly ConsumedStream[] = CONSUMED_STREAMS) =>
  settles(async () => {
    for (const { stream, consumer } of streams) {
      const { num_pending, num_ack_pending } = await manager.consumers.info(stream, consumer);
      expect({ consumer, num_pending, num_ack_pending }).toEqual({ consumer, num_pending: 0, num_ack_pending: 0 });
    }
  });

const linesSince = (mark: number, level: string) => logger.lines.slice(mark).filter((line) => line.level === level);

describe("the four durable consumers over NATS and PostgreSQL", () => {
  it("start with one stream of four, say which are missing, and record from all four once they exist", async () => {
    const id = tenant(1);
    const [tenants, ...missing] = CONSUMED_STREAMS as [ConsumedStream, ...ConsumedStream[]];
    await addStream(tenants);
    // Twice on purpose: nothing sets Nats-Msg-Id here, so the broker keeps both and only the inbox can tell.
    await publishTenantCreated(id, 1);
    await publishTenantCreated(id, 1);

    await whileConsuming(async () => {
      await logHas(id, 1);
      await settles(() => {
        const warned = linesSince(0, "warn").filter((line) => line.message === MISSING_STREAM).map((line) => (line.fields as { stream: string }).stream);
        expect([...new Set(warned)].sort()).toEqual(missing.map((stream) => stream.stream).sort());
        return Promise.resolve();
      });

      for (const stream of missing) await addStream(stream);
      await publish("payments", "DepositSucceeded", id, eventId(2), { depositId: "dep-1", userId: "user-1", amount: 500 });
      await publish("markets", "MarketOpened", id, eventId(3), { marketId: "m-1", adminId: "admin-1" });
      await publish("trading", "TradeExecuted", id, eventId(4), { marketId: "m-1", userId: "user-1" });
      await publish("payments", "DepositSucceeded", id, eventId(2), { depositId: "dep-1", userId: "user-1", amount: 500 });
      // A type nobody has heard of, on a stream audit reads.
      await publish("markets", "WidgetRetired", id, eventId(5), ["anything", 1], "si.chance.future.WidgetRetired.v9");

      const log = await logHas(id, 5);
      expect(log.map((entry) => entry.eventId).sort()).toEqual([1, 2, 3, 4, 5].map(eventId));
      expect(log[0]).toMatchObject({ eventId: eventId(1), eventType: "si.chance.tenants.TenantCreated.v1", subject: id });
      expect(log.find((entry) => entry.eventId === eventId(3))).toMatchObject({ source: "/chance/markets", subject: "m-1", actor: "admin-1", correlationId: "corr", causationId: "cause" });
      expect(log.find((entry) => entry.eventId === eventId(5))).toMatchObject({ eventType: "si.chance.future.WidgetRetired.v9", payload: ["anything", 1] });
      expect(verifyChain(log)).toEqual({ valid: true, entries: 5, brokenAtSeq: null });
      expect(await useCases().verifyChain(id)).toMatchObject({ valid: true, entries: 5, brokenAtSeq: null });
      await nothingPending();
    });
  });

  it("drop a message that is no event, without its body in the log, and go on with the next", async () => {
    const id = tenant(2);
    const mark = logger.lines.length;
    await publishRaw(`chance.markets.Broken.${id}`, "{ this is not json");
    await publishRaw(`chance.markets.Broken.${id}`, JSON.stringify({ specversion: "1.0", id: "no-tenant", type: "t", source: "s", data: { secret: "do-not-log" } }));
    await publishTenantCreated(id, 10);
    await publish("markets", "MarketOpened", id, eventId(11), { marketId: "m-2" });

    await whileConsuming(async () => {
      const log = await logHas(id, 2);
      expect(log.map((entry) => entry.eventId)).toEqual([eventId(10), eventId(11)]);
      await nothingPending();
    });

    const dropped = linesSince(mark, "error");
    expect(dropped.map((line) => line.fields)).toEqual([1, 2].map(() => ({ needsPerson: true, subject: `chance.markets.Broken.${id}` })));
    expect(JSON.stringify(logger.lines.slice(mark))).not.toContain("do-not-log");
  });

  it("hold an event of a tenant without a log until its TenantCreated came, then record it behind that", async () => {
    const id = tenant(3);
    const mark = logger.lines.length;
    await publish("payments", "DepositSucceeded", id, eventId(21), { depositId: "dep-3", userId: "user-3" });

    await whileConsuming(async () => {
      await settles(() => {
        const held = linesSince(mark, "info").filter((line) => line.message?.includes("has no log yet"));
        expect(held.map((line) => line.fields)).toContainEqual(expect.objectContaining({ eventId: eventId(21), tenantId: id }));
        return Promise.resolve();
      });
      await expect(logOf(id)).rejects.toMatchObject({ code: "tenant_not_ready" });

      await publishTenantCreated(id, 20);
      const log = await logHas(id, 2);
      expect(log.map((entry) => entry.eventType)).toEqual(["si.chance.tenants.TenantCreated.v1", "si.chance.payments.DepositSucceeded.v1"]);
      await nothingPending([streamOf("tenants"), streamOf("payments")]);
    });
    expect(linesSince(mark, "error")).toEqual([]);
  });

  it("go on from their saved position after a restart: what was published meanwhile is recorded, nothing twice", async () => {
    const id = tenant(4);
    await publishTenantCreated(id, 30);
    await publish("markets", "MarketOpened", id, eventId(31), { marketId: "m-4", adminId: "admin-4" });
    await whileConsuming(async () => {
      await logHas(id, 2);
      await nothingPending();
    });

    // Nobody is listening now.
    await publish("trading", "TradeExecuted", id, eventId(32), { marketId: "m-4", userId: "user-9" });
    const mark = logger.lines.length;

    await whileConsuming(async () => {
      const log = await logHas(id, 3);
      expect(log.at(-1)).toMatchObject({ seq: 3, eventId: eventId(32), actor: "user-9" });
      await nothingPending();
    });
    // A consumer that began at the start of its stream would have met every earlier event again.
    expect(linesSince(mark, "info").filter((line) => line.message?.startsWith("This consumer handled an event with this id before"))).toEqual([]);
    expect(await useCases().verifyChain(id)).toMatchObject({ valid: true, entries: 3, brokenAtSeq: null });
  });

  it("record an event in the trace that its header names, statement by statement, with no value in it and no trace in the entry", async () => {
    const id = tenant(8);
    const [traceId, publishing] = ["0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331"];
    const traces = await startTraceStore();
    const tracing = await startTracing({ service: "audit", version: "test", endpoint: traces.url, tenantOf: () => null, logger });
    const tracedPool = createPool(postgres.getConnectionUri(), 2);
    traceDatabase(tracedPool);
    await publish("tenants", "TenantCreated", id, eventId(70), { tenantId: id, name: "Private Name" }, undefined, `00-${traceId}-${publishing}-01`);
    const consumers = startConsumers(streamHandlers({ ...deps, store: new PostgresStore(tracedPool, logger) }));
    try {
      await logHas(id, 1);
      await publish("markets", "MarketOpened", id, eventId(71), { marketId: "private-market", adminId: "private-admin" }, undefined, `00-${traceId}-${publishing}-01`);
      await publish("markets", "MarketOpened", id, eventId(72), { marketId: "m-8" });
      const log = await logHas(id, 3);
      expect(JSON.stringify(log)).not.toContain(traceId);
      expect(await useCases().verifyChain(id)).toMatchObject({ valid: true, entries: 3, brokenAtSeq: null });
      await nothingPending();
    } finally {
      await consumers.stop();
      await tracedPool.end();
      await tracing.stop();
      await traces.close();
    }

    const spans = traces.spans();
    const [created, opened, ...others] = spans.filter(({ kind }) => kind === "consumer");
    expect(others).toEqual([]);
    const work = (parent: typeof created) => spans.filter(({ parentSpanId }) => parentSpanId === parent?.spanId).map(({ name }) => name);
    for (const span of [created, opened]) expect(span).toMatchObject({ traceId, parentSpanId: publishing, failed: false });
    expect(work(opened)).toEqual([
      "SELECT shared.inbox",
      "pool.connect",
      "BEGIN",
      "SELECT shared.tenant_registry",
      "SELECT set_config",
      "INSERT shared.inbox",
      "SELECT pg_advisory_xact_lock",
      "SELECT audit_entries",
      "INSERT audit_entries",
      "COMMIT",
    ]);
    // The tenant's schema is made in the same transaction, from the text of the migration files.
    expect(work(created)).toEqual(expect.arrayContaining(["CREATE", "INSERT shared.tenant_registry", "INSERT audit_entries", "COMMIT"]));
    expect(new Set(spans.map((span) => span.traceId))).toEqual(new Set([traceId]));
    expect(traces.raw()).not.toMatch(/private|VALUES|WHERE|\$1/i);
  });

  // An update: the durables are there, made by the version before with other settings.
  it("read on when a new version wants other settings, and bring them to the broker", async () => {
    const id = tenant(13);
    for (const { stream, consumer } of CONSUMED_STREAMS) await manager.consumers.update(stream, consumer, { max_ack_pending: 1000 });
    await publishTenantCreated(id, 120);
    await publish("markets", "MarketOpened", id, eventId(121), { marketId: "m-12" });
    await whileConsuming(async () => {
      await logHas(id, 2);
      await nothingPending();
    });
    for (const { stream, consumer } of CONSUMED_STREAMS) expect((await manager.consumers.info(stream, consumer)).config.max_ack_pending).toBe(-1);
  });

  it("stop after the event in hand and give the other fetched ones back, so the next instance need not wait for them", async () => {
    const id = tenant(7);
    const { stream, consumer: durable, subjects: filterSubject } = streamOf("markets");
    await publishTenantCreated(id, 60);
    await whileConsuming(async () => {
      await logHas(id, 1);
      await nothingPending();
    });
    for (const n of [61, 62, 63, 64]) await publish("markets", "MarketOpened", id, eventId(n), { marketId: `m-${n}` });

    const record = streamHandlers(deps).find((entry) => entry.stream.stream === stream)?.handler;
    let handled = 0;
    let goOn: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (goOn = resolve));
    const leaving = new NatsEventConsumer(natsUrl, logger, [
      {
        stream,
        durable,
        filterSubject,
        handler: async (event) => {
          handled += 1;
          await held;
          await record?.(event);
        },
      },
    ]);
    leaving.start();
    await settles(async () => expect((await manager.consumers.info(stream, durable)).num_ack_pending).toBe(4));
    const stopping = leaving.stop();
    goOn();
    await stopping;
    expect(handled).toBe(1);

    // Well under the minute after which the broker would deliver them again by itself.
    await whileConsuming(async () => {
      await settles(() => logHas(id, 5), 20_000);
      await nothingPending();
    });
    expect(await useCases().verifyChain(id)).toMatchObject({ valid: true, entries: 5, brokenAtSeq: null });
  });

  it("drop an event with a lone surrogate in its id or its data, which PostgreSQL could not keep as it was, and record the one behind it", async () => {
    const id = tenant(5);
    const mark = logger.lines.length;
    await publishTenantCreated(id, 40);
    await publish("markets", "MarketOpened", id, "ev-\ud800", { marketId: "m-5" });
    await publish("markets", "MarketOpened", id, eventId(41), { marketId: "m-\udc00" });
    await publish("markets", "MarketOpened", id, eventId(42), { "k\ud83d": 1 });
    await publish("markets", "MarketOpened", id, eventId(43), { marketId: "m-ok" });

    await whileConsuming(async () => {
      const log = await logHas(id, 2);
      expect(log.at(-1)).toMatchObject({ eventId: eventId(43), subject: "m-ok" });
      await nothingPending([streamOf("tenants"), streamOf("markets")]);
    });
    expect(linesSince(mark, "error")).toHaveLength(3);
    expect(await useCases().verifyChain(id)).toMatchObject({ valid: true, entries: 2, brokenAtSeq: null });
  });

  it("share the events between two Pods, record each once and keep the chain of every tenant whole", async () => {
    const ids = [tenant(11), tenant(12)];
    const recorded = new Map<string, string[]>();
    for (const [n, id] of ids.entries()) {
      await publishTenantCreated(id, 200 + n);
      recorded.set(id, [eventId(200 + n)]);
    }
    await whileConsuming(async () => {
      for (const id of ids) await logHas(id, 1);
      await nothingPending();
    });

    const mark = logger.lines.length;
    const pods = [startPod(), startPod()];
    try {
      // Both ask before there is anything, so the broker has two to hand the messages to.
      await settles(async () => {
        for (const { stream, consumer } of CONSUMED_STREAMS) expect((await manager.consumers.info(stream, consumer)).num_waiting, consumer).toBeGreaterThanOrEqual(2);
      });
      const events = [["tenants", "MemberJoined"], ["payments", "DepositSucceeded"], ["markets", "MarketOpened"], ["trading", "TradeExecuted"]] as const;
      let n = 210;
      for (const round of [1, 2, 3, 4, 5, 6]) {
        for (const [service, name] of events) {
          for (const id of ids) {
            n += 1;
            recorded.get(id)?.push(eventId(n));
            // In one round twice in a row, so that both Pods have the same event in hand.
            for (let copy = 0; copy < (round === 3 ? 2 : 1); copy += 1) await publish(service, name, id, eventId(n), { userId: "user-1" });
          }
        }
      }
      for (const id of ids) {
        const log = await logHas(id, 25);
        expect(log.map((entry) => entry.eventId).sort()).toEqual(recorded.get(id));
        expect(await useCases().verifyChain(id)).toMatchObject({ valid: true, entries: 25, brokenAtSeq: null });
      }
      await nothingPending();
    } finally {
      await Promise.all(pods.map((pod) => pod.stop()));
    }

    const deliveries = CONSUMED_STREAMS.map(({ consumer }) => pods.map(({ handled }) => handled.get(consumer) ?? 0));
    for (const ofConsumer of deliveries) expect(Math.min(...ofConsumer), JSON.stringify(deliveries)).toBeGreaterThan(0);
    // 48 events, 8 of them twice, and nothing came again: without the lock two appends want the same seq, and one fails.
    expect(deliveries.flat().reduce((sum, count) => sum + count)).toBe(56);
    expect(linesSince(mark, "info").filter((line) => line.message?.startsWith("This consumer handled an event with this id before"))).toHaveLength(8);
    expect([...linesSince(mark, "warn"), ...linesSince(mark, "error")]).toEqual([]);
  });

  it("record the events of the others while more than a thousand of one tenant wait for its log", async () => {
    const [stuck, other] = [tenant(9), tenant(10)];
    await Promise.all(Array.from({ length: 1100 }, (_, n) => publish("markets", "MarketOpened", stuck, eventId(9000 + n), { marketId: "m-9" })));
    await publishTenantCreated(other, 90);
    await publish("markets", "MarketOpened", other, eventId(91), { marketId: "m-10" });

    await whileConsuming(async () => {
      expect((await logHas(other, 2)).at(-1)).toMatchObject({ eventId: eventId(91) });
    });
    await manager.streams.purge(streamOf("markets").stream, { filter: `chance.markets.*.${stuck}` });
  });

  it("go on recording after a stream was deleted and made again under them", async () => {
    const id = tenant(6);
    const trading = streamOf("trading");
    const warnings = (mark: number) => linesSince(mark, "warn").filter((line) => (line.fields as { stream?: string }).stream === trading.stream);
    await publishTenantCreated(id, 50);

    await whileConsuming(async () => {
      await publish("trading", "TradeExecuted", id, eventId(51), { marketId: "m-6", userId: "user-1" });
      await logHas(id, 2);

      const mark = logger.lines.length;
      await manager.streams.delete(trading.stream);
      await settles(() => {
        expect(warnings(mark).length).toBeGreaterThan(0);
        return Promise.resolve();
      }, 60_000);

      await addStream(trading);
      await publish("trading", "TradeExecuted", id, eventId(52), { marketId: "m-6", userId: "user-2" });
      const log = await settles(() => logHas(id, 3), 60_000);
      expect(log.at(-1)).toMatchObject({ eventId: eventId(52), actor: "user-2" });
      expect(await useCases().verifyChain(id)).toMatchObject({ valid: true, entries: 3, brokenAtSeq: null });
    });
  }, 240_000);

  it("go on recording, over the connection they have, once the broker is back with an empty disk and the streams are made again", async () => {
    const id = tenant(14);
    const port = await freePort();
    const address = `nats://127.0.0.1:${port}`;
    /** On a port of the host that stays the same, as the address of a Service does. */
    const startBroker = () =>
      new GenericContainer(NATS_IMAGE).withCommand(["--jetstream"]).withExposedPorts({ container: 4222, host: port }).withWaitStrategy(Wait.forLogMessage(/Server is ready/)).start();
    /** The owner of the stream makes it and publishes one event. */
    const publishThere = async (n: number, name: string, data: Record<string, unknown>) => {
      const nc = await connect({ servers: address });
      const { stream, subjects } = streamOf("tenants");
      const { streams } = await jetstreamManager(nc);
      await streams.info(stream).catch(() => streams.add({ name: stream, subjects: [subjects] }));
      const event = { specversion: "1.0", id: eventId(n), type: `si.chance.tenants.${name}.v1`, source: "/chance/tenants", time: new Date().toISOString(), tenantid: id, data };
      await jetstream(nc).publish(`chance.tenants.${name}.${id}`, JSON.stringify(event));
      await nc.close();
    };

    let own = await startBroker();
    const [handler] = streamHandlers(deps).filter(({ stream }) => stream.stream === "TENANTS");
    if (handler === undefined) throw new Error("nobody reads TENANTS");
    const spec = { stream: "TENANTS", durable: handler.stream.consumer, filterSubject: handler.stream.subjects, handler: handler.handler };
    const consumers = new NatsEventConsumer(address, logger, [spec], { retryMs: 200, maxRetryMs: 500 });
    try {
      await publishThere(600, "TenantCreated", { tenantId: id, name: "Acme" });
      consumers.start();
      await logHas(id, 1);

      await own.stop();
      own = await startBroker();
      // Before the consumers can notice: the stream is there again, and only their position is gone.
      await publishThere(601, "MemberJoined", { tenantId: id, userId: "user-1" });

      const log = await vi.waitFor(async () => {
        const entries = await logOf(id);
        expect(entries).toHaveLength(2);
        return entries;
      }, { timeout: 90_000, interval: 200 });
      expect(log.at(-1)).toMatchObject({ seq: 2, eventId: eventId(601) });
    } finally {
      await consumers.stop();
      await own.stop();
    }
  }, 240_000);
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
