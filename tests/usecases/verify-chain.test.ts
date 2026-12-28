import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../../src/domain/audit-entry.js";
import { MAX_CONCURRENT_VERIFIES, VERIFY_BUSY_RETRY_SECONDS, createUseCases } from "../../src/usecases/application.js";
import { TenantNotReady, Unavailable } from "../../src/usecases/errors.js";
import type { Store, UseCaseDeps } from "../../src/usecases/ports.js";
import { VERIFY_MAX_ENTRIES, VERIFY_PAGE_SIZE, verifyAuditChain } from "../../src/usecases/verify-chain.js";
import { EVENT_TIME, TENANT_A, TENANT_B, cloudEvent, createCore, eventId, tenantCreated } from "../support/harness.js";

const TENANT_C = "018f3c1e-7a00-7000-8000-0000000000cc";
const INTACT = (entries: number) => ({ valid: true, entries, brokenAtSeq: null, next: null });
const BROKEN_AT = (seq: number, entries: number) => ({ valid: false, entries, brokenAtSeq: seq, next: null });

/** A tenant's log of `count` entries as the consumer wrote it, oldest first, and the core that holds it. */
async function recorded(count: number) {
  const core = createCore();
  await core.record(tenantCreated(TENANT_A, 1));
  for (let n = 2; n <= count; n += 1) await core.record(cloudEvent({ id: eventId(n), data: { marketId: `m-${n}`, n } }));
  const log = await core.store.tenantTransaction(TENANT_A, ({ entries }) => entries.readChain(0, count + 1));
  return { core, log };
}

/**
 * A store that hands out the given log as it is, so a test can serve one that was changed behind the service's back.
 * It notes every page read and how many transactions were open at once.
 */
function serving(log: readonly AuditEntry[]) {
  const seen = { pages: [] as Array<[afterSeq: number, limit: number]>, transactions: 0, mostOpen: 0 };
  let open = 0;
  const store: Store = {
    ping: () => Promise.resolve(),
    wasProcessed: () => Promise.reject(new Error("a verification asks for no event")),
    purgeInbox: () => Promise.reject(new Error("a verification purges nothing")),
    tenantTransaction: async (_tenantId, work) => {
      seen.transactions += 1;
      open += 1;
      seen.mostOpen = Math.max(seen.mostOpen, open);
      try {
        return await work({
          inbox: { markProcessed: () => Promise.reject(new Error("a verification marks nothing")) },
          entries: {
            append: () => Promise.reject(new Error("a verification appends nothing")),
            list: () => Promise.reject(new Error("a verification pages by seq, not by filter")),
            readChain: (afterSeq, limit) => {
              seen.pages.push([afterSeq, limit]);
              return Promise.resolve(log.filter((entry) => entry.seq > afterSeq).slice(0, limit));
            },
          },
        });
      } finally {
        open -= 1;
      }
    },
  };
  return { store, seen };
}

const over = (deps: UseCaseDeps, store: Store): UseCaseDeps => ({ ...deps, store });

describe("verifying a log that nobody touched", () => {
  it("is valid and counts every entry", async () => {
    const { core } = await recorded(12);
    expect(await core.useCases.verifyChain(TENANT_A)).toEqual(INTACT(12));
  });

  it("is broken at its first entry for a log that was emptied: none begins without one", async () => {
    const core = createCore();
    await core.store.tenantTransaction(TENANT_A, () => Promise.resolve(), { provisionAt: EVENT_TIME });
    expect(await core.useCases.verifyChain(TENANT_A)).toEqual(BROKEN_AT(1, 0));
  });

  it("is TenantNotReady for a tenant without a log", async () => {
    await expect(createCore().useCases.verifyChain(TENANT_A)).rejects.toBeInstanceOf(TenantNotReady);
  });
});

describe("reading the log in pages", () => {
  it("starts at seq 1, continues after the last seq of each page and stops at a short page", async () => {
    const { core, log } = await recorded(10);
    const { store, seen } = serving(log);
    expect(await verifyAuditChain(over(core.deps, store), TENANT_A, { pageSize: 4 })).toEqual(INTACT(10));
    expect(seen.pages).toEqual([[0, 4], [4, 4], [8, 4]]);
  });

  it("needs one more, empty read when the log ends exactly on a page boundary", async () => {
    const { core, log } = await recorded(8);
    const { store, seen } = serving(log);
    expect(await verifyAuditChain(over(core.deps, store), TENANT_A, { pageSize: 4 })).toEqual(INTACT(8));
    expect(seen.pages).toEqual([[0, 4], [4, 4], [8, 4]]);
  });

  it("reads each page in a transaction of its own and holds one at a time", async () => {
    const { core, log } = await recorded(12);
    const { store, seen } = serving(log);
    await verifyAuditChain(over(core.deps, store), TENANT_A, { pageSize: 5 });
    expect(seen).toMatchObject({ transactions: 3, mostOpen: 1 });
  });

  it("reads 500 entries at a time unless told otherwise", async () => {
    const { core, log } = await recorded(2);
    const { store, seen } = serving(log);
    await verifyAuditChain(over(core.deps, store), TENANT_A);
    expect(VERIFY_PAGE_SIZE).toBe(500);
    expect(seen.pages).toEqual([[0, VERIFY_PAGE_SIZE]]);
  });

  it.each([0, -1, 2.5, Number.NaN])("refuses a page size of %s instead of calling an unread log valid", async (pageSize) => {
    const { core, log } = await recorded(2);
    const { store, seen } = serving(log);
    await expect(verifyAuditChain(over(core.deps, store), TENANT_A, { pageSize })).rejects.toBeInstanceOf(RangeError);
    expect(seen.transactions).toBe(0);
  });
});

describe("verifying a log piece by piece", () => {
  const headOf = (log: readonly AuditEntry[], seq: number) => ({ seq, hash: log[seq - 1]?.hash ?? "" });

  it("stops after so many entries and says where the next piece begins, until the log ends", async () => {
    const { core, log } = await recorded(10);
    const { store, seen } = serving(log);
    const piece = (after?: { seq: number; hash: string }) => verifyAuditChain(over(core.deps, store), TENANT_A, { after, maxEntries: 4, pageSize: 3 });

    const first = await piece();
    expect(first).toEqual({ valid: true, entries: 4, brokenAtSeq: null, next: headOf(log, 4) });
    // Three, one, and one more to see whether the log goes on.
    expect(seen.pages).toEqual([[0, 3], [3, 1], [4, 1]]);
    const second = await piece(headOf(log, 4));
    expect(second).toEqual({ valid: true, entries: 4, brokenAtSeq: null, next: headOf(log, 8) });
    expect(await piece(headOf(log, 8))).toEqual(INTACT(2));
    expect(await piece(headOf(log, 10))).toEqual(INTACT(0));
  });

  it("has nothing to go on to when the log ends with the piece", async () => {
    const { core, log } = await recorded(8);
    expect(await verifyAuditChain(over(core.deps, serving(log).store), TENANT_A, { maxEntries: 8, pageSize: 4 })).toEqual(INTACT(8));
  });

  it("names a wrong entry by its number in the log, also the first one of a piece, and says where to go on all the same", async () => {
    const { core, log } = await recorded(9);
    const removed = log.filter((entry) => entry.seq !== 5);
    const verify = (after?: { seq: number; hash: string }) => verifyAuditChain(over(core.deps, serving(removed).store), TENANT_A, { after, maxEntries: 4 });

    expect(await verify()).toMatchObject({ valid: true, entries: 4, next: { seq: 4 } });
    expect(await verify(headOf(log, 4))).toEqual(BROKEN_AT(6, 4));
    expect(await verifyAuditChain(over(core.deps, serving(removed).store), TENANT_A, { maxEntries: 6 })).toEqual({ ...BROKEN_AT(6, 6), next: headOf(log, 7) });
  });

  it("names the entry it should start after when that one is gone or has another hash by now", async () => {
    const { core, log } = await recorded(6);
    const verify = (entries: readonly AuditEntry[], after: { seq: number; hash: string }) => verifyAuditChain(over(core.deps, serving(entries).store), TENANT_A, { after });

    // Cut off at the end since the piece before.
    expect(await verify(log.slice(0, 3), headOf(log, 5))).toEqual(BROKEN_AT(5, 0));
    expect(await verify(log.filter(({ seq }) => seq !== 4), headOf(log, 4))).toEqual(BROKEN_AT(4, 0));
    expect(await verify(log, { seq: 4, hash: "f".repeat(64) })).toEqual(BROKEN_AT(4, 0));
  });

  it("names the entry it should start after when its fields were changed and its hash was left alone", async () => {
    const { core, log } = await recorded(6);
    for (const change of [{ payload: { marketId: "m-4", n: 5 } }, { actor: "somebody-else" }, { prevHash: "f".repeat(64) }, { prevHash: "none" }]) {
      const changed = log.map((entry) => (entry.seq === 4 ? { ...entry, ...change } : entry));
      expect(await verifyAuditChain(over(core.deps, serving(changed).store), TENANT_A, { after: headOf(log, 4) }), JSON.stringify(change)).toEqual(BROKEN_AT(4, 0));
    }
  });

  it("ends early once nobody waits for the answer", async () => {
    const { core, log } = await recorded(10);
    const { store, seen } = serving(log);
    const caller = new AbortController();
    const hangingUp: Store = {
      ...store,
      tenantTransaction: async (tenantId, work, options) => {
        const page = await store.tenantTransaction(tenantId, work, options);
        if (seen.pages.length === 2) caller.abort();
        return page;
      },
    };

    await verifyAuditChain(over(core.deps, hangingUp), TENANT_A, { pageSize: 2, signal: caller.signal });

    expect(seen.pages).toEqual([[0, 2], [2, 2]]);
  });

  it("takes 100 000 entries at a time unless told otherwise, and never none", async () => {
    expect(VERIFY_MAX_ENTRIES).toBe(100_000);
    const { core, log } = await recorded(5);
    const useCases = createUseCases(over(core.deps, serving(log).store), { verifyMaxEntries: 3 });
    expect(await useCases.verifyChain(TENANT_A)).toMatchObject({ entries: 3, next: headOf(log, 3) });
    expect(await useCases.verifyChain(TENANT_A, { after: headOf(log, 3) })).toEqual(INTACT(2));
    await expect(verifyAuditChain(core.deps, TENANT_A, { maxEntries: 0 })).rejects.toBeInstanceOf(RangeError);
  });
});

describe("verifying a log that was changed", () => {
  const verify = async (core: ReturnType<typeof createCore>, log: readonly AuditEntry[]) => verifyAuditChain(over(core.deps, serving(log).store), TENANT_A, { pageSize: 3 });
  const changed = (log: readonly AuditEntry[], seq: number, change: Partial<AuditEntry>): AuditEntry[] => log.map((entry) => (entry.seq === seq ? { ...entry, ...change } : entry));

  it.each<[string, number, Partial<AuditEntry>]>([
    ["payload", 5, { payload: { marketId: "m-5", n: 50 } }],
    ["actor", 2, { actor: "somebody-else" }],
    ["time", 6, { occurredAt: new Date(EVENT_TIME.getTime() + 1) }],
    ["hash", 4, { hash: "f".repeat(64) }],
    ["previous hash", 7, { prevHash: "a".repeat(64) }],
  ])("names the entry whose %s was changed, and still counts the entries after it", async (_what, seq, change) => {
    const { core, log } = await recorded(8);
    expect(await verify(core, changed(log, seq, change))).toEqual(BROKEN_AT(seq, 8));
  });

  it("names the entry after the gap when one was removed, in the middle or at the start", async () => {
    const { core, log } = await recorded(8);
    expect(await verify(core, log.filter((entry) => entry.seq !== 4))).toEqual(BROKEN_AT(5, 7));
    expect(await verify(core, log.slice(1))).toEqual(BROKEN_AT(2, 7));
  });

  it("names the first of two entries that traded their numbers, across a page boundary too", async () => {
    const { core, log } = await recorded(8);
    const [third, fourth] = [log[2] as AuditEntry, log[3] as AuditEntry];
    const reordered = log.map((entry) => (entry.seq === 3 ? { ...fourth, seq: 3 } : entry.seq === 4 ? { ...third, seq: 4 } : entry));
    expect(await verify(core, reordered)).toEqual(BROKEN_AT(3, 8));
  });

  it("reports the first break only, however many follow", async () => {
    const { core, log } = await recorded(8);
    const twice = changed(changed(log, 3, { subject: "another" }), 6, { subject: "another" });
    expect(await verify(core, twice)).toEqual(BROKEN_AT(3, 8));
  });

  it("cannot see entries cut off at the end (contracts/README.md says how to notice that)", async () => {
    const { core, log } = await recorded(8);
    expect(await verify(core, log.slice(0, 5))).toEqual(INTACT(5));
  });
});

describe("verifications at once", () => {
  /** A store whose transactions wait until the test lets them go. */
  function held(log: readonly AuditEntry[]) {
    const inner = serving(log).store;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store: Store = { ...inner, tenantTransaction: (tenantId, work, options) => gate.then(() => inner.tenantTransaction(tenantId, work, options)) };
    return { store, release };
  }

  it("runs two at a time by default, of two tenants, and refuses a third tenant with verify_busy and a retry time", async () => {
    const { core, log } = await recorded(4);
    const { store, release } = held(log);
    const useCases = createUseCases(over(core.deps, store));

    const running = [TENANT_A, TENANT_B].map((tenantId) => useCases.verifyChain(tenantId));
    const refused: unknown = await useCases.verifyChain(TENANT_C).catch((error: unknown) => error);

    expect(MAX_CONCURRENT_VERIFIES).toBe(2);
    expect(refused).toBeInstanceOf(Unavailable);
    expect(refused).toMatchObject({ kind: "unavailable", code: "verify_busy", retryAfterSeconds: VERIFY_BUSY_RETRY_SECONDS });
    release();
    expect(await Promise.all(running)).toEqual([INTACT(4), INTACT(4)]);
  });

  it("runs one check per tenant: a second one of the same tenant is refused, another tenant's goes ahead", async () => {
    const { core, log } = await recorded(3);
    const { store, release } = held(log);
    const useCases = createUseCases(over(core.deps, store), { maxConcurrentVerifies: 5 });

    const first = useCases.verifyChain(TENANT_A);
    const again: unknown = await useCases.verifyChain(TENANT_A).catch((error: unknown) => error);
    const other = useCases.verifyChain(TENANT_B);

    expect(again).toBeInstanceOf(Unavailable);
    expect(again).toMatchObject({ code: "verify_busy", retryAfterSeconds: VERIFY_BUSY_RETRY_SECONDS });
    release();
    expect(await Promise.all([first, other])).toEqual([INTACT(3), INTACT(3)]);
    expect(await useCases.verifyChain(TENANT_A)).toEqual(INTACT(3));
  });

  it("takes the next one as soon as a running one is done", async () => {
    const { core, log } = await recorded(3);
    const { store, release } = held(log);
    const useCases = createUseCases(over(core.deps, store), { maxConcurrentVerifies: 1 });

    const first = useCases.verifyChain(TENANT_A);
    await expect(useCases.verifyChain(TENANT_B)).rejects.toMatchObject({ code: "verify_busy" });
    release();
    await first;
    expect(await useCases.verifyChain(TENANT_B)).toEqual(INTACT(3));
  });

  it("gives the place back when a verification fails, the tenant's own one too", async () => {
    const { core } = await recorded(1);
    const down: Store = { ...serving([]).store, tenantTransaction: () => Promise.reject(new Error("the database is down")) };
    const useCases = createUseCases(over(core.deps, down), { maxConcurrentVerifies: 1 });
    for (let attempt = 1; attempt <= 3; attempt += 1) await expect(useCases.verifyChain(TENANT_A)).rejects.toThrow("the database is down");
    await expect(useCases.verifyChain(TENANT_B)).rejects.toThrow("the database is down");
  });
});
