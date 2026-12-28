import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { GENESIS_HASH, verifyChain } from "../../src/domain/hash-chain.js";
import { MAX_JSON_DEPTH } from "../../src/domain/json.js";
import { CONSUMED_STREAMS } from "../../src/domain/streams.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import type { Store } from "../../src/usecases/ports.js";
import { recordEventHandler, streamHandlers } from "../../src/usecases/record-event.js";
import { EVENT_TIME, MARKET_ID, TENANT_A, TENANT_B, cloudEvent, createCore, eventId, receivedEvent, tenantCreated } from "../support/harness.js";

type Core = ReturnType<typeof createCore>;

/** The tenant's whole log, oldest first. */
const logOf = async (core: Core, tenant = TENANT_A) => (await core.useCases.listEntries(tenant, { limit: 100 })).items.reverse();

const messages = (core: Core, start: string) => core.events.lines.filter((line) => line.message?.startsWith(start));

describe("recording an event", () => {
  it("starts a tenant's log with its TenantCreated, chained to the genesis hash", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));

    expect(await logOf(core)).toEqual([
      expect.objectContaining({
        seq: 1,
        eventId: eventId(1),
        eventType: "si.chance.tenants.TenantCreated.v1",
        source: "/chance/tenants",
        subject: TENANT_A,
        actor: null,
        occurredAt: EVENT_TIME,
        prevHash: GENESIS_HASH,
        payload: { tenantId: TENANT_A, name: "Acme" },
      }),
    ]);
    expect(messages(core, "Recorded an event").map((line) => line.fields)).toEqual([expect.objectContaining({ seq: 1, tenantId: TENANT_A })]);
  });

  it("names the request behind the event in the log, and nothing where the event names none", async () => {
    const core = createCore();
    await core.record({ ...tenantCreated(TENANT_A, 1), correlationid: undefined });
    const deposit = cloudEvent({ id: eventId(2), correlationid: "req-of-a-deposit" });
    await core.record(deposit);
    await core.record(deposit);

    const [created, recorded] = messages(core, "Recorded an event").map((line) => line.fields);
    expect(created).not.toHaveProperty("correlationId");
    expect(recorded).toMatchObject({ eventId: eventId(2), correlationId: "req-of-a-deposit" });
    expect(messages(core, "This consumer handled")[0]?.fields).toMatchObject({ correlationId: "req-of-a-deposit" });
  });

  it("chains the events that follow, in order and without gaps", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    core.clock.advanceMs(1000);
    await core.record(cloudEvent({ id: eventId(2), data: { marketId: MARKET_ID, adminId: "admin-1" } }));
    await core.record(cloudEvent({ id: eventId(3), type: "si.chance.payments.DepositSucceeded.v1", source: "/chance/payments", data: { depositId: "dep-1", userId: "user-1", amount: 500 } }));

    const log = await logOf(core);
    expect(log.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(log[1]).toMatchObject({ subject: MARKET_ID, actor: "admin-1", correlationId: "corr-1", causationId: "req-1", prevHash: log[0]?.hash, recordedAt: new Date(EVENT_TIME.getTime() + 1000) });
    expect(log[2]).toMatchObject({ subject: "dep-1", actor: "user-1", prevHash: log[1]?.hash });
    expect(verifyChain(log)).toEqual({ valid: true, entries: 3, brokenAtSeq: null });
  });

  it("records a type it has never seen, data and all", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    await core.record(cloudEvent({ id: eventId(2), type: "si.chance.later.GadgetRetired.v4", source: "/chance/later", data: [1, "x", { y: null }] }));
    expect((await logOf(core))[1]).toMatchObject({ eventType: "si.chance.later.GadgetRetired.v4", subject: TENANT_A, actor: null, payload: [1, "x", { y: null }] });
  });

  it("records data nested as deeply as a message may bring it", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    let data: object = {};
    for (let level = 0; level < MAX_JSON_DEPTH; level += 1) data = { next: data };
    await core.record(cloudEvent({ id: eventId(2), data }));

    expect(await core.useCases.verifyChain(TENANT_A)).toMatchObject({ valid: true, entries: 2 });
  });

  it("acknowledges a redelivery without a new entry, and logs that it did", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    await core.record(cloudEvent({ id: eventId(2) }));
    await core.record(cloudEvent({ id: eventId(2) }));
    await core.record(tenantCreated(TENANT_A, 1));

    expect((await logOf(core)).map((entry) => entry.seq)).toEqual([1, 2]);
    expect(messages(core, "This consumer handled an event with this id before").map((line) => (line.fields as { eventId: string }).eventId)).toEqual([eventId(2), eventId(1)]);
  });

  it("begins no new log for an organization that has left when its events are read again, and waits for none", async () => {
    const core = createCore();
    const handled = new Set<string>();
    // Its schema and its registry row are gone, as after a removal; the inbox has no tenant and keeps what it knew.
    const store: Store = Object.assign(Object.create(core.store) as Store, { wasProcessed: (consumer: string, id: string) => Promise.resolve(handled.has(`${consumer} ${id}`)) });
    for (const n of [1, 2]) handled.add(`audit-tenants ${eventId(n)}`);
    const handler = recordEventHandler({ ...core.deps, store }, "audit-tenants");

    await handler(receivedEvent(tenantCreated(TENANT_A, 1)));
    await handler(receivedEvent({ id: eventId(2) }));

    await expect(core.store.tenantTransaction(TENANT_A, () => Promise.resolve())).rejects.toBeInstanceOf(TenantNotReady);
    expect(messages(core, "This consumer handled")).toHaveLength(2);
  });

  it("keeps one entry for an id another consumer recorded first, and leaves no gap", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    await core.record(cloudEvent({ id: eventId(2) }));
    await recordEventHandler(core.deps, "audit-other")(receivedEvent({ id: eventId(2) }));
    await core.record(cloudEvent({ id: eventId(3) }));

    const log = await logOf(core);
    expect(log.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(verifyChain(log).valid).toBe(true);
    expect(core.events.lines.filter((line) => line.level === "warn").map((line) => line.message)).toEqual(["An event with this id is in the log already; not recorded again"]);
  });

  it("refuses an event of a tenant without a log, keeping nothing, not even the inbox row", async () => {
    const core = createCore();
    await expect(core.record(cloudEvent({ id: eventId(2) }))).rejects.toBeInstanceOf(TenantNotReady);
    await expect(core.useCases.listEntries(TENANT_A, {})).rejects.toBeInstanceOf(TenantNotReady);

    // Redelivered after the tenant's TenantCreated, the same event is recorded.
    await core.record(tenantCreated(TENANT_A, 1));
    await core.record(cloudEvent({ id: eventId(2) }));
    expect((await logOf(core)).map((entry) => entry.eventId)).toEqual([eventId(1), eventId(2)]);
  });

  it("gives every tenant its own numbers and chain", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    await core.record(tenantCreated(TENANT_B, 2));
    await core.record(cloudEvent({ id: eventId(3), tenantid: TENANT_A }));
    await core.record(cloudEvent({ id: eventId(5), tenantid: TENANT_B }));
    await core.record(cloudEvent({ id: eventId(4), tenantid: TENANT_B }));

    const a = await logOf(core, TENANT_A);
    const b = await logOf(core, TENANT_B);
    expect(a.map((entry) => [entry.seq, entry.eventId])).toEqual([
      [1, eventId(1)],
      [2, eventId(3)],
    ]);
    expect(b.map((entry) => [entry.seq, entry.eventId])).toEqual([
      [1, eventId(2)],
      [2, eventId(5)],
      [3, eventId(4)],
    ]);
    expect(verifyChain(a).valid && verifyChain(b).valid).toBe(true);
  });

  it("numbers twenty events that arrive at once from 2 to 21 and chains them", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    await Promise.all(Array.from({ length: 20 }, (_, n) => core.record(cloudEvent({ id: eventId(100 + n), data: { marketId: `m-${n}` } }))));

    const log = await logOf(core);
    expect(log.map((entry) => entry.seq)).toEqual(Array.from({ length: 21 }, (_, n) => n + 1));
    expect(verifyChain(log)).toEqual({ valid: true, entries: 21, brokenAtSeq: null });
  });

  it("keeps neither entry nor inbox row when the commit fails, so a redelivery records it afresh", async () => {
    const memory = new MemoryStore();
    let failCommit = true;
    const store: Store = {
      ping: () => memory.ping(),
      wasProcessed: (consumer, id) => memory.wasProcessed(consumer, id),
      purgeInbox: (olderThan) => memory.purgeInbox(olderThan),
      tenantTransaction: (tenantId, work, options) =>
        memory.tenantTransaction(
          tenantId,
          async (repositories) => {
            const result = await work(repositories);
            if (failCommit) throw new Error("commit failed");
            return result;
          },
          options,
        ),
    };
    const handler = recordEventHandler({ ...createCore().deps, store }, "audit-test");
    const created = receivedEvent(tenantCreated(TENANT_A, 1));

    await expect(handler(created)).rejects.toThrow("commit failed");
    await expect(memory.tenantTransaction(TENANT_A, () => Promise.resolve())).rejects.toBeInstanceOf(TenantNotReady);
    failCommit = false;
    await handler(created);
    const all = { types: [], from: null, to: null, correlationId: null, actor: null, subject: null, before: null, limit: 10 };
    expect(await memory.tenantTransaction(TENANT_A, ({ entries }) => entries.list(all))).toHaveLength(1);
  });
});

describe("the handlers of the four streams", () => {
  it("are one per stream, each with its durable consumer's inbox name", async () => {
    const core = createCore();
    const handlers = streamHandlers(core.deps);
    expect(handlers.map(({ stream }) => stream)).toEqual(CONSUMED_STREAMS);
    expect(CONSUMED_STREAMS.map(({ stream, consumer }) => `${stream} ${consumer}`)).toEqual(["TENANTS audit-tenants", "PAYMENTS audit-payments", "MARKETS audit-markets", "TRADING audit-trading"]);

    // One id through two streams: two inboxes, one entry.
    const [tenants, payments] = handlers;
    await tenants?.handler(receivedEvent(tenantCreated(TENANT_A, 1)));
    await payments?.handler(receivedEvent({ id: eventId(1) }));
    expect((await logOf(core)).map((entry) => entry.seq)).toEqual([1]);
  });

  it("let only TENANTS create a log: TenantCreated elsewhere is an ordinary event of an unknown tenant", async () => {
    const core = createCore();
    const [, payments, markets, trading] = streamHandlers(core.deps);
    for (const handler of [payments, markets, trading]) await expect(handler?.handler(receivedEvent(tenantCreated(TENANT_B, 7)))).rejects.toBeInstanceOf(TenantNotReady);
    await expect(core.useCases.listEntries(TENANT_B, {})).rejects.toBeInstanceOf(TenantNotReady);
  });
});
