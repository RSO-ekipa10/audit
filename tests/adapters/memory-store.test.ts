import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { buildEntry } from "../../src/domain/audit-entry.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import type { EntryQuery, TenantRepositories } from "../../src/usecases/ports.js";
import { EVENT_TIME, TENANT_A, TENANT_B, eventId, receivedEvent } from "../support/harness.js";

const AT = new Date("2026-11-01T10:00:05.000Z");
const ALL: EntryQuery = { types: [], from: null, to: null, correlationId: null, actor: null, subject: null, before: null, limit: 100 };

/** Appends the event with id number n to the log of the transaction's tenant. */
const appendEvent = (repositories: TenantRepositories, n: number, overrides: Record<string, unknown> = {}) =>
  repositories.entries.append((head) => buildEntry(receivedEvent({ id: eventId(n), ...overrides }), AT, head));

async function provisioned(...tenants: string[]): Promise<MemoryStore> {
  const store = new MemoryStore();
  for (const tenant of tenants) await store.tenantTransaction(tenant, () => Promise.resolve(), { provisionAt: AT });
  return store;
}

const seqs = (store: MemoryStore, tenant = TENANT_A) => store.tenantTransaction(tenant, async ({ entries }) => (await entries.readChain(0, 100)).map((entry) => entry.seq));

describe("the memory store", () => {
  it("answers the readiness ping", async () => {
    await expect(new MemoryStore().ping()).resolves.toBeUndefined();
  });

  it("refuses a tenant without a schema, and an id that is no UUID before anything else", async () => {
    const store = new MemoryStore();
    let ran = false;
    await expect(store.tenantTransaction(TENANT_A, () => Promise.resolve((ran = true)))).rejects.toBeInstanceOf(TenantNotReady);
    await expect(store.tenantTransaction("acme", () => Promise.resolve((ran = true)), { provisionAt: AT })).rejects.toThrow("UUID");
    expect(ran).toBe(false);
  });

  it("provisions a tenant in the transaction, whatever the case of its id, and only when the work succeeds", async () => {
    const store = new MemoryStore();
    await expect(store.tenantTransaction(TENANT_B, () => Promise.reject(new Error("boom")), { provisionAt: AT })).rejects.toThrow("boom");
    await expect(store.tenantTransaction(TENANT_B, () => Promise.resolve())).rejects.toBeInstanceOf(TenantNotReady);

    await store.tenantTransaction(TENANT_A.toUpperCase(), () => Promise.resolve(), { provisionAt: AT });
    await expect(store.tenantTransaction(TENANT_A, () => Promise.resolve("ok"))).resolves.toBe("ok");
  });

  it("drops the entries and the inbox rows of a transaction whose work throws", async () => {
    const store = await provisioned(TENANT_A);
    const failed = store.tenantTransaction(TENANT_A, async (repositories) => {
      await repositories.inbox.markProcessed("audit-markets", { id: eventId(1), type: "t" }, AT);
      await appendEvent(repositories, 1);
      throw new Error("after the append");
    });
    await expect(failed).rejects.toThrow("after the append");

    await store.tenantTransaction(TENANT_A, async (repositories) => {
      await expect(repositories.inbox.markProcessed("audit-markets", { id: eventId(1), type: "t" }, AT)).resolves.toBe(true);
      await expect(appendEvent(repositories, 1)).resolves.toMatchObject({ seq: 1 });
    });
  });

  it("keeps the inbox per consumer, an event id once per log, and seq without gaps", async () => {
    const store = await provisioned(TENANT_A, TENANT_B);
    await store.tenantTransaction(TENANT_A, async (repositories) => {
      await expect(repositories.inbox.markProcessed("audit-markets", { id: "e-1", type: "t" }, AT)).resolves.toBe(true);
      await expect(repositories.inbox.markProcessed("audit-markets", { id: "e-1", type: "t" }, AT)).resolves.toBe(false);
      await expect(repositories.inbox.markProcessed("audit-trading", { id: "e-1", type: "t" }, AT)).resolves.toBe(true);
      await appendEvent(repositories, 1);
      await expect(appendEvent(repositories, 1)).resolves.toBeNull();
      await appendEvent(repositories, 2);
    });
    await store.tenantTransaction(TENANT_A, (repositories) => appendEvent(repositories, 2));
    await store.tenantTransaction(TENANT_A, (repositories) => appendEvent(repositories, 3));
    // Another tenant's log starts from 1, and the same event id is new there.
    await store.tenantTransaction(TENANT_B, (repositories) => appendEvent(repositories, 1, { tenantid: TENANT_B }));

    expect(await seqs(store)).toEqual([1, 2, 3]);
    expect(await seqs(store, TENANT_B)).toEqual([1]);
  });

  it("runs transactions one after the other, so the second sees what the first committed", async () => {
    const store = await provisioned(TENANT_A);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = store.tenantTransaction(TENANT_A, async (repositories) => {
      await gate;
      return appendEvent(repositories, 1);
    });
    const second = store.tenantTransaction(TENANT_A, (repositories) => appendEvent(repositories, 2));
    release();

    await expect(first).resolves.toMatchObject({ seq: 1 });
    await expect(second).resolves.toMatchObject({ seq: 2, prevHash: (await first)?.hash });
  });

  it("goes on after a failed transaction", async () => {
    const store = await provisioned(TENANT_A);
    await expect(store.tenantTransaction(TENANT_A, () => Promise.reject(new Error("first")))).rejects.toThrow("first");
    await expect(store.tenantTransaction(TENANT_A, (repositories) => appendEvent(repositories, 1))).resolves.toMatchObject({ seq: 1 });
  });

  it("hands out entries nobody can change", async () => {
    const store = await provisioned(TENANT_A);
    const entry = await store.tenantTransaction(TENANT_A, (repositories) => appendEvent(repositories, 1));
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => Object.assign(entry ?? {}, { subject: "forged" })).toThrow(TypeError);
  });

  it("reads the chain in seq order after a seq, and lists newest first under the filters", async () => {
    const store = await provisioned(TENANT_A);
    const time = (seconds: number) => new Date(EVENT_TIME.getTime() + seconds * 1000).toISOString();
    await store.tenantTransaction(TENANT_A, async (repositories) => {
      await appendEvent(repositories, 1, { time: time(1), data: { marketId: "m-1", adminId: "admin" } });
      await appendEvent(repositories, 2, { time: time(2), type: "si.chance.payments.DepositSucceeded.v1", data: { depositId: "d-1", userId: "u-1" }, correlationid: "c-2" });
      await appendEvent(repositories, 3, { time: time(3), data: { marketId: "m-1", userId: "u-1" } });
      await appendEvent(repositories, 4, { time: time(4), type: "si.chance.trading.TradeExecuted.v1", data: { marketId: "m-2", userId: "u-2" } });
    });
    const list = (query: Partial<EntryQuery>) => store.tenantTransaction(TENANT_A, async ({ entries }) => (await entries.list({ ...ALL, ...query })).map((entry) => entry.seq));

    expect(await store.tenantTransaction(TENANT_A, async ({ entries }) => (await entries.readChain(1, 2)).map((entry) => entry.seq))).toEqual([2, 3]);
    expect(await list({})).toEqual([4, 3, 2, 1]);
    expect(await list({ limit: 2 })).toEqual([4, 3]);
    expect(await list({ before: 3 })).toEqual([2, 1]);
    expect(await list({ types: ["si.chance.payments.DepositSucceeded.v1", "si.chance.trading.TradeExecuted.v1"] })).toEqual([4, 2]);
    expect(await list({ subject: "m-1" })).toEqual([3, 1]);
    expect(await list({ actor: "u-1" })).toEqual([3, 2]);
    expect(await list({ correlationId: "c-2" })).toEqual([2]);
    expect(await list({ from: new Date(time(2)), to: new Date(time(3)) })).toEqual([3, 2]);
    expect(await list({ subject: "m-1", actor: "u-1" })).toEqual([3]);
  });
});
