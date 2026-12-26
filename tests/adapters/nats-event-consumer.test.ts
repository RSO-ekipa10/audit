import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ACK_WAIT_MS, NatsEventConsumer } from "../../src/adapters/nats/nats-event-consumer.js";
import type { ConsumerSpec, NatsEventConsumerOptions } from "../../src/adapters/nats/nats-event-consumer.js";
import { PROVISION_STATEMENT_TIMEOUT_MS } from "../../src/adapters/postgres/migrate.js";
import type { ReceivedEvent } from "../../src/domain/envelope.js";
import { SHUTDOWN_TIMEOUT_MS } from "../../src/shutdown.js";
import { FakeNats } from "../support/fake-nats.js";
import { RecordingLogger, cloudEvent, eventId } from "../support/harness.js";
import { ownPorts } from "../support/ports.js";

// The consumers against a stand-in for the broker, which can go away and come back; tests/integration has a real one.

// How long these take is up to a busy machine; only a test that hangs gets this far.
const PATIENT = { timeout: 15_000, interval: 5 };
vi.setConfig({ testTimeout: 40_000 });

const MARKETS = { stream: "MARKETS", durable: "audit-markets", filterSubject: "chance.markets.>" };
const TRADING = { stream: "TRADING", durable: "audit-trading", filterSubject: "chance.trading.>" };

describe("the durable consumers", () => {
  let own: Awaited<ReturnType<typeof ownPorts>>;
  let broker: FakeNats;
  let logger: RecordingLogger;
  let running: NatsEventConsumer[];
  let recorded: string[];

  beforeAll(async () => {
    own = await ownPorts();
  });
  afterAll(() => own.release());
  beforeEach(() => {
    broker = new FakeNats(own.ports[0] as number);
    broker.addStream("MARKETS");
    logger = new RecordingLogger();
    running = [];
    recorded = [];
  });
  afterEach(async () => {
    for (const consumer of running) await consumer.stop();
    await broker.down();
  });

  const record = (event: ReceivedEvent): Promise<void> => {
    recorded.push(event.id);
    return Promise.resolve();
  };
  function consume(url: string, specs: ConsumerSpec[] = [{ ...MARKETS, handler: record }], options: NatsEventConsumerOptions = { retryMs: 5, maxRetryMs: 20 }) {
    const consumer = new NatsEventConsumer(url, logger, specs, options);
    running.push(consumer);
    consumer.start();
    return consumer;
  }
  const publish = (n: number, stream = "MARKETS") => broker.publish(stream, `chance.${stream.toLowerCase()}.Event.${n}`, cloudEvent({ id: eventId(n) }));
  const eventually = (expectations: () => void) => vi.waitFor(expectations, PATIENT);
  const warnings = () => logger.lines.filter(({ level }) => level === "warn");

  it("start at the stream's first message, keep their place under their name, and are never given up on", async () => {
    publish(1);
    consume(await broker.up());

    await eventually(() => expect(broker.verdicts).toEqual([{ subject: "chance.markets.Event.1", delivery: 1, kind: "+ACK", delayMs: null }]));
    expect(broker.configOf("MARKETS", "audit-markets")).toMatchObject({
      durable_name: "audit-markets",
      filter_subject: "chance.markets.>",
      deliver_policy: "all",
      ack_policy: "explicit",
      max_deliver: -1,
      max_ack_pending: -1,
      ack_wait: ACK_WAIT_MS * 1_000_000,
    });
  });

  it("have longer for an event than the slowest one may take: a new tenant that waits for the migration lock", () => {
    expect(ACK_WAIT_MS).toBeGreaterThan(PROVISION_STATEMENT_TIMEOUT_MS + 10_000);
  });

  it("give an event back that could not be recorded, longer each time, and acknowledge it once it is", async () => {
    let failures = 3;
    const handler = (event: ReceivedEvent) => (failures-- > 0 ? Promise.reject(new Error("the database is down")) : record(event));
    publish(1);
    consume(await broker.up(), [{ ...MARKETS, handler }]);

    await eventually(() => expect(recorded).toEqual([eventId(1)]));
    await eventually(() => expect(broker.verdicts.map(({ kind, delayMs }) => [kind, delayMs])).toEqual([["-NAK", 1000], ["-NAK", 2000], ["-NAK", 4000], ["+ACK", null]]));
  });

  it("handle an event whose headers cannot be read like one without any, and go on with the next", async () => {
    broker.publish("MARKETS", "chance.markets.Event.1", cloudEvent({ id: eventId(1) }), { "Trace Id": "1", traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" });
    publish(2);
    consume(await broker.up());

    await eventually(() => expect(broker.verdicts.map(({ kind }) => kind)).toEqual(["+ACK", "+ACK"]));
    expect(recorded).toEqual([eventId(1), eventId(2)]);
    expect(warnings()).toEqual([]);
  });

  it("do not wait for each other: with one stream missing the rest is read, and that one as soon as it exists", async () => {
    publish(1);
    consume(await broker.up(), [{ ...TRADING, handler: record }, { ...MARKETS, handler: record }]);
    await eventually(() => expect(recorded).toEqual([eventId(1)]));
    await eventually(() => expect(warnings().length).toBeGreaterThan(1));
    expect(warnings()[0]).toMatchObject({ fields: { stream: "TRADING", attempt: 1 }, message: expect.stringContaining("does not exist yet") });

    broker.addStream("TRADING");
    publish(2, "TRADING");
    await eventually(() => expect(recorded).toEqual([eventId(1), eventId(2)]));
  });

  it("tell which of them the broker refuses, until it takes them", async () => {
    broker.addStream("TRADING");
    broker.creationError = { code: 400, err_code: 10_148, description: "consumer already exists" };
    const consumer = consume(await broker.up(), [{ ...MARKETS, handler: record }, { ...TRADING, handler: record }]);
    await eventually(() => expect(consumer.refused()).toEqual(["audit-markets", "audit-trading"]));

    broker.creationError = null;
    publish(1);
    await eventually(() => expect(recorded).toEqual([eventId(1)]));
    await eventually(() => expect(consumer.refused()).toEqual([]));
  });

  it("do not call it a refusal when the broker is away or busy, a stream is missing, or they have read before", async () => {
    const url = await broker.up();
    await broker.down();
    const consumer = consume(url, [{ ...MARKETS, handler: record }, { ...TRADING, handler: record }]);
    await eventually(() => expect(warnings().length).toBeGreaterThan(2));
    expect(consumer.refused()).toEqual([]);

    broker.creationError = { code: 503, err_code: 10_008, description: "JetStream system temporarily unavailable" };
    await broker.up();
    const tries = () => warnings().filter(({ fields }) => "stream" in fields && fields.stream === "MARKETS").length;
    const before = tries();
    await eventually(() => expect(tries()).toBeGreaterThan(before + 2));
    await eventually(() => expect(warnings().some(({ message }) => message?.includes("does not exist yet"))).toBe(true));
    expect(consumer.refused()).toEqual([]);

    broker.creationError = null;
    publish(1);
    await eventually(() => expect(recorded).toEqual([eventId(1)]));
    // Refused as a client, they begin anew, with their consumers too.
    await broker.down();
    broker.refusing = true;
    broker.creationError = { code: 400, err_code: 10_148, description: "consumer already exists" };
    const read = tries();
    await broker.up();
    await eventually(() => expect(tries()).toBeGreaterThan(read));
    let asked = 0;
    broker.onRequest = (subject) => void (asked += subject.includes("CREATE.MARKETS") ? 1 : 0);
    broker.refusing = false;
    await eventually(() => expect(asked).toBeGreaterThan(2));
    expect(consumer.refused()).toEqual([]);
  });

  it("keep trying a broker that is not there, with waits that double up to a limit, and read on once it is", async () => {
    const url = await broker.up();
    await broker.down();
    const pauses = vi.spyOn(globalThis, "setTimeout");
    // Numbers that no other timer uses.
    consume(url, undefined, { retryMs: 7, maxRetryMs: 61 });
    await eventually(() => expect(warnings().length).toBeGreaterThan(6));
    const waits = pauses.mock.calls.map(([, ms]) => ms).filter((ms) => ms !== undefined && (ms === 61 || (ms < 61 && ms % 7 === 0 && ms > 0)));
    pauses.mockRestore();
    expect(waits.slice(0, 6)).toEqual([7, 14, 28, 56, 61, 61]);

    publish(1);
    await broker.up();
    await eventually(() => expect(recorded).toEqual([eventId(1)]));
  });

  it("go on after the broker was away for a while, from where they were", async () => {
    const url = await broker.up();
    consume(url);
    publish(1);
    await eventually(() => expect(broker.verdicts).toHaveLength(1));

    await broker.down();
    publish(2);
    await broker.up();
    await eventually(() => expect(recorded).toEqual([eventId(1), eventId(2)]));
  });

  it("connect anew after a broker that came back refused them for a while, which ends the client's own attempts", async () => {
    const url = await broker.up();
    consume(url);
    publish(1);
    await eventually(() => expect(broker.verdicts).toHaveLength(1));

    await broker.down();
    broker.refusing = true;
    await broker.up();
    await eventually(() => expect(warnings().length).toBeGreaterThan(1));
    broker.refusing = false;
    publish(2);
    await eventually(() => expect(recorded).toEqual([eventId(1), eventId(2)]));
  });

  it("finish and acknowledge the event in hand before they stop, and give the fetched ones back for the next instance", async () => {
    let finish: () => void = () => undefined;
    const handler = (event: ReceivedEvent) => record(event).then(() => new Promise<void>((resolve) => (finish = resolve)));
    publish(1);
    publish(2);
    const url = await broker.up();
    const consumer = consume(url, [{ ...MARKETS, handler }]);
    await eventually(() => expect(recorded).toEqual([eventId(1)]));

    let stopped = false;
    const stopping = consumer.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect({ stopped, verdicts: broker.verdicts }).toEqual({ stopped: false, verdicts: [] });
    finish();
    await stopping;

    expect(recorded).toEqual([eventId(1)]);
    await eventually(() => expect(broker.verdicts.map(({ subject, kind }) => [subject, kind])).toEqual([["chance.markets.Event.1", "+ACK"], ["chance.markets.Event.2", "-NAK"]]));
    consume(url);
    await eventually(() => expect(recorded).toEqual([eventId(1), eventId(2)]));
  });

  it("stop as well when they were only getting ready to read", async () => {
    let stopping: Promise<void> | undefined;
    const consumer = consume(await broker.up());
    broker.onRequest = (subject) => {
      if (subject.includes(".CONSUMER.INFO.")) stopping ??= consumer.stop();
    };
    await eventually(() => expect(stopping).toBeDefined());
    // A consumer nobody tells to stop reads on, and the test runs into its time limit.
    await stopping;
  });

  it.each([["before it said anything", true], ["after they had begun to read", false]])("stop in the time a shutdown has when the broker hangs, %s", async (_when, fromTheStart) => {
    broker.silent = fromTheStart;
    publish(1);
    const consumer = consume(await broker.up());
    if (!fromTheStart) await eventually(() => expect(broker.verdicts).toHaveLength(1));
    broker.silent = true;

    const at = performance.now();
    await consumer.stop();
    expect(performance.now() - at).toBeLessThan(SHUTDOWN_TIMEOUT_MS);
  });

  it("stop at once while they wait for the next attempt", async () => {
    const url = await broker.up();
    await broker.down();
    const consumer = consume(url, undefined, { retryMs: 3_600_000, maxRetryMs: 3_600_000 });
    await eventually(() => expect(warnings()).toHaveLength(1));
    // Without that the test runs into its time limit.
    await consumer.stop();
  });
});
