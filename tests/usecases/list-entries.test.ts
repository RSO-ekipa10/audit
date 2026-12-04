import { describe, expect, it } from "vitest";
import { TenantNotReady, ValidationFailed } from "../../src/usecases/errors.js";
import { DEFAULT_LIMIT, MAX_LIMIT, MAX_TYPES, decodeCursor, encodeCursor } from "../../src/usecases/list-entries.js";
import type { ListInput } from "../../src/usecases/list-entries.js";
import { MARKET_ID, TENANT_A, TENANT_B, cloudEvent, createCore, eventId, tenantCreated } from "../support/harness.js";

const OPENED = "si.chance.markets.MarketOpened.v1";
const DEPOSITED = "si.chance.payments.DepositSucceeded.v1";
const TRADED = "si.chance.trading.TradeExecuted.v1";
const hour = (h: number): string => `2026-11-01T${String(h).padStart(2, "0")}:00:00.000Z`;

/** Tenant A: TenantCreated (seq 1, at 10:00) and seq 2 to 7 an hour apart from 11:00; tenant B: its TenantCreated. */
async function seeded() {
  const core = createCore();
  await core.record(tenantCreated(TENANT_A, 1));
  const events = [
    { type: OPENED, time: hour(11), correlationid: "c-1", data: { marketId: MARKET_ID, adminId: "admin-1" } },
    { type: DEPOSITED, time: hour(12), correlationid: "c-2", data: { depositId: "dep-1", userId: "user-1" } },
    { type: DEPOSITED, time: hour(13), correlationid: "c-2", data: { depositId: "dep-2", userId: "user-2" } },
    { type: TRADED, time: hour(14), correlationid: "c-3", data: { marketId: MARKET_ID, userId: "user-1" } },
    { type: OPENED, time: hour(15), correlationid: "c-1", data: { marketId: "m-2", adminId: "admin-2" } },
    { type: TRADED, time: hour(16), correlationid: "c-4", data: { marketId: "m-2", userId: "user-2" } },
  ];
  for (const [n, event] of events.entries()) await core.record(cloudEvent({ id: eventId(10 + n), ...event }));
  await core.record(tenantCreated(TENANT_B, 99));
  return core;
}

const seqs = async (core: ReturnType<typeof createCore>, input: ListInput) => (await core.useCases.listEntries(TENANT_A, input)).items.map((entry) => entry.seq);

describe("listing the log", () => {
  it("gives the tenant's own entries, newest first", async () => {
    const core = await seeded();
    expect(await seqs(core, {})).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect((await core.useCases.listEntries(TENANT_B, {})).items.map((entry) => entry.eventId)).toEqual([eventId(99)]);
  });

  it("filters by type the same way for one value, repeated values and a comma list", async () => {
    const core = await seeded();
    expect(await seqs(core, { type: [DEPOSITED] })).toEqual([4, 3]);
    expect(await seqs(core, { type: [OPENED, TRADED] })).toEqual([7, 6, 5, 2]);
    expect(await seqs(core, { type: [`${OPENED}, ${TRADED}`, " ", OPENED] })).toEqual([7, 6, 5, 2]);
    expect(await seqs(core, { type: ["si.chance.nothing.Never.v1"] })).toEqual([]);
  });

  it("filters by when the event occurred, both ends included", async () => {
    const core = await seeded();
    expect(await seqs(core, { from: hour(12), to: hour(14) })).toEqual([5, 4, 3]);
    expect(await seqs(core, { from: "2026-11-01T13:00:00+01:00" })).toEqual([7, 6, 5, 4, 3]);
    expect(await seqs(core, { to: hour(10) })).toEqual([1]);
  });

  it("filters by correlation id, actor and subject, alone and together", async () => {
    const core = await seeded();
    expect(await seqs(core, { correlationId: "c-2" })).toEqual([4, 3]);
    expect(await seqs(core, { actor: "user-1" })).toEqual([5, 3]);
    expect(await seqs(core, { subject: "m-2" })).toEqual([7, 6]);
    expect(await seqs(core, { subject: MARKET_ID, actor: "user-1", type: [TRADED], correlationId: "c-3", from: hour(14), to: hour(14) })).toEqual([5]);
  });

  it("pages with an opaque cursor, without overlap, and gives the last page no cursor", async () => {
    const core = await seeded();
    const first = await core.useCases.listEntries(TENANT_A, { limit: 3 });
    const second = await core.useCases.listEntries(TENANT_A, { limit: 3, cursor: first.nextCursor ?? "" });
    const third = await core.useCases.listEntries(TENANT_A, { limit: 3, cursor: second.nextCursor ?? "" });
    expect([first, second, third].map((page) => page.items.map((entry) => entry.seq))).toEqual([[7, 6, 5], [4, 3, 2], [1]]);
    expect(first.nextCursor).toBe(encodeCursor(5));
    expect(third.nextCursor).toBeNull();
    // A page that ends exactly with the log has none either.
    expect((await core.useCases.listEntries(TENANT_A, { limit: 7 })).nextCursor).toBeNull();
  });

  it("keeps the next pages in place when an entry is appended meanwhile, with the filters applied", async () => {
    const core = await seeded();
    const first = await core.useCases.listEntries(TENANT_A, { limit: 2, type: [OPENED, TRADED] });
    await core.record(cloudEvent({ id: eventId(50), type: OPENED }));
    const second = await core.useCases.listEntries(TENANT_A, { limit: 2, type: [OPENED, TRADED], cursor: first.nextCursor ?? "" });
    expect(first.items.map((entry) => entry.seq)).toEqual([7, 6]);
    expect(second.items.map((entry) => entry.seq)).toEqual([5, 2]);
  });

  it("pages by 50 unless told otherwise, and takes 1 to 100", async () => {
    expect([DEFAULT_LIMIT, MAX_LIMIT]).toEqual([50, 100]);
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    for (let n = 2; n <= 60; n += 1) await core.record(cloudEvent({ id: eventId(n) }));

    const page = await core.useCases.listEntries(TENANT_A, {});
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).toBe(encodeCursor(11));
    expect((await core.useCases.listEntries(TENANT_A, { limit: 100 })).items).toHaveLength(60);
    for (const limit of [0, 101, -1, 2.5, Number.NaN]) {
      await expect(core.useCases.listEntries(TENANT_A, { limit }), String(limit)).rejects.toMatchObject({ kind: "validation", fields: [{ field: "limit" }] });
    }
  });

  it("names every bad field in one ValidationFailed", async () => {
    const core = await seeded();
    const failure: unknown = await core.useCases
      .listEntries(TENANT_A, { from: "yesterday", to: "2026-13-40T00:00:00Z", correlationId: "", actor: "a".repeat(256), subject: "", cursor: "made-up", limit: 0 })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ValidationFailed);
    expect((failure as ValidationFailed).fields.map(({ field }) => field).sort()).toEqual(["actor", "correlationId", "cursor", "from", "limit", "subject", "to"]);
  });

  it("refuses from after to, more than 20 types and an overlong type", async () => {
    const core = await seeded();
    await expect(core.useCases.listEntries(TENANT_A, { from: hour(12), to: hour(11) })).rejects.toMatchObject({ fields: [{ field: "from" }] });
    const types = Array.from({ length: MAX_TYPES + 1 }, (_, n) => `t-${n}`);
    await expect(core.useCases.listEntries(TENANT_A, { type: types })).rejects.toMatchObject({ fields: [{ field: "type" }] });
    await expect(core.useCases.listEntries(TENANT_A, { type: [types.slice(0, MAX_TYPES).join(",")] })).resolves.toMatchObject({ items: [] });
    await expect(core.useCases.listEntries(TENANT_A, { type: ["t".repeat(256)] })).rejects.toMatchObject({ fields: [{ field: "type" }] });
  });

  it("is TenantNotReady for a tenant without a log", async () => {
    await expect(createCore().useCases.listEntries(TENANT_A, {})).rejects.toBeInstanceOf(TenantNotReady);
  });
});

describe("cursors", () => {
  it("round-trip a position", () => {
    for (const seq of [1, 7, 987_654_321, Number.MAX_SAFE_INTEGER]) expect(decodeCursor(encodeCursor(seq))).toBe(seq);
  });

  it("refuse anything this service did not hand out", () => {
    const b64 = (text: string) => Buffer.from(text).toString("base64url");
    const forged = ["", "abc", "seq:5", b64("seq:0"), b64("seq:-5"), b64("seq:05"), b64("seq:5 "), b64("seq:9007199254740993"), b64("seq:99999999999999999"), b64("tenant:5"), `${encodeCursor(5)}!!`, `${encodeCursor(5)}=`];
    for (const cursor of forged) expect(decodeCursor(cursor), cursor).toBeNull();
  });
});
