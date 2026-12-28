import { describe, expect, it } from "vitest";
import { ACTOR_KEYS, SUBJECT_KEYS, buildEntry, entryFields } from "../../src/domain/audit-entry.js";
import { GENESIS_HASH, computeHash } from "../../src/domain/hash-chain.js";
import { EVENT_TIME, MARKET_ID, TENANT_A, eventId, receivedEvent } from "../support/harness.js";

const RECORDED = new Date("2026-11-01T10:00:03.000Z");
const fieldsOf = (overrides: Record<string, unknown>) => entryFields(receivedEvent(overrides), RECORDED);

describe("the subject", () => {
  it("is looked for under these keys, in this order", () => {
    expect(SUBJECT_KEYS).toEqual(["marketId", "depositId", "withdrawalId", "userId", "tenantId"]);
  });

  // The data lists the keys in the opposite order on purpose: the key order of SUBJECT_KEYS decides, not the data's.
  it.each([
    [{ tenantId: "t", userId: "u", withdrawalId: "w", depositId: "d", marketId: "m" }, "m"],
    [{ tenantId: "t", userId: "u", withdrawalId: "w", depositId: "d" }, "d"],
    [{ tenantId: "t", userId: "u", withdrawalId: "w" }, "w"],
    [{ tenantId: "t", userId: "u" }, "u"],
    [{ tenantId: "t" }, "t"],
  ])("is taken from %j as %j", (data, subject) => {
    expect(fieldsOf({ data }).subject).toBe(subject);
  });

  it("is the member who joined, also through a market's share link", () => {
    const type = "si.chance.tenants.MemberJoined.v1";
    expect(fieldsOf({ type, data: { tenantId: "t", userId: "u", marketId: "m", via: "share_link" } }).subject).toBe("u");
    expect(fieldsOf({ type, data: { tenantId: "t", marketId: "m" } }).subject).toBe("m");
  });

  it("falls back to the envelope's tenant id: data without those keys, or data that is not an object", () => {
    for (const data of [{ question: "Q?" }, {}, [MARKET_ID], MARKET_ID, 5]) expect(fieldsOf({ data }).subject).toBe(TENANT_A);
  });

  it("skips values that are not usable text and takes the next key", () => {
    expect(fieldsOf({ data: { marketId: 5, depositId: "", withdrawalId: "w-1" } }).subject).toBe("w-1");
    expect(fieldsOf({ data: { marketId: null, depositId: ["d"], userId: "u".repeat(256), tenantId: "t-1" } }).subject).toBe("t-1");
    expect(fieldsOf({ data: { marketId: "m".repeat(255) } }).subject).toBe("m".repeat(255));
  });

  it("ignores the CloudEvent subject attribute", () => {
    expect(fieldsOf({ subject: "market/other", data: { question: "Q?" } }).subject).toBe(TENANT_A);
  });
});

describe("the actor", () => {
  it("is the first of these keys, or null", () => {
    expect(ACTOR_KEYS).toEqual(["actorId", "changedBy", "closedBy", "resolvedBy", "userId", "adminId"]);
    expect(fieldsOf({ data: { adminId: "a", userId: "u", actorId: "x" } }).actor).toBe("x");
    expect(fieldsOf({ data: { adminId: "a", userId: "u" } }).actor).toBe("u");
    expect(fieldsOf({ data: { adminId: "a" } }).actor).toBe("a");
    expect(fieldsOf({ data: { marketId: MARKET_ID } }).actor).toBeNull();
  });

  it("skips values that are not usable text", () => {
    expect(fieldsOf({ data: { actorId: 1, userId: "", adminId: "a-1" } }).actor).toBe("a-1");
    expect(fieldsOf({ data: { actorId: "x".repeat(256) } }).actor).toBeNull();
    expect(fieldsOf({ data: ["a"] }).actor).toBeNull();
  });

  // The data as the contracts of tenants, markets and trading have it.
  it.each<[string, Record<string, unknown>, string | null]>([
    ["tenants.MemberRoleChanged", { userId: "bob", oldRole: "trader", newRole: "tenant-admin", changedBy: "anna" }, "anna"],
    ["markets.MarketOpened", { marketId: MARKET_ID, creatorId: "anna" }, "anna"],
    ["trading.MarketFunded", { marketId: MARKET_ID, creatorId: "anna" }, "anna"],
    ["markets.MarketClosed", { marketId: MARKET_ID, closedBy: "system:auto-close" }, "system:auto-close"],
    ["markets.MarketResolved", { marketId: MARKET_ID, resolvedBy: "cora", creatorId: "anna" }, "cora"],
    ["trading.MarketSettled", { marketId: MARKET_ID, creatorId: "anna" }, null],
  ])("is who did it, in %s", (type, data, actor) => {
    expect(fieldsOf({ type: `si.chance.${type}.v1`, data }).actor).toBe(actor);
  });

  it("may be the subject as well, for a user's own event", () => {
    expect(fieldsOf({ data: { userId: "user-7" } })).toMatchObject({ subject: "user-7", actor: "user-7" });
  });
});

describe("the fields of an entry", () => {
  it("come from the envelope, with the data as the payload", () => {
    const data = { marketId: MARKET_ID, question: "Q?", inner: { list: [1, 2] } };
    expect(fieldsOf({ data })).toEqual({
      eventId: eventId(1),
      eventType: "si.chance.markets.MarketOpened.v1",
      source: "/chance/markets",
      subject: MARKET_ID,
      actor: null,
      occurredAt: EVENT_TIME,
      recordedAt: RECORDED,
      correlationId: "corr-1",
      causationId: "req-1",
      payload: data,
    });
  });

  it("use the recording time for an event without a time", () => {
    expect(fieldsOf({ time: undefined })).toMatchObject({ occurredAt: RECORDED, recordedAt: RECORDED });
  });

  it("record an unknown type from an unknown source with the ids its data happens to hold", () => {
    expect(fieldsOf({ type: "si.chance.later.GadgetRetired.v2", source: "/chance/later", data: { gadgetId: "g-1", userId: "u-1" } })).toMatchObject({
      eventType: "si.chance.later.GadgetRetired.v2",
      source: "/chance/later",
      subject: "u-1",
      actor: "u-1",
      payload: { gadgetId: "g-1", userId: "u-1" },
    });
  });

  it("have null correlation and causation ids when the event has none", () => {
    expect(fieldsOf({ correlationid: undefined, causationid: undefined })).toMatchObject({ correlationId: null, causationId: null });
  });
});

describe("building an entry", () => {
  it("starts a tenant's log at seq 1 from the genesis hash", () => {
    const entry = buildEntry(receivedEvent({ data: { marketId: MARKET_ID, adminId: "admin-1" } }), RECORDED, null);
    expect(entry).toMatchObject({ seq: 1, prevHash: GENESIS_HASH, subject: MARKET_ID, actor: "admin-1" });
    expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.hash).toBe(computeHash(entry));
  });

  it("links to the head: the next seq, the head's hash", () => {
    const first = buildEntry(receivedEvent(), RECORDED, null);
    const second = buildEntry(receivedEvent({ id: eventId(2) }), RECORDED, first);
    expect(second).toMatchObject({ seq: 2, prevHash: first.hash, eventId: eventId(2) });
    expect(second.hash).not.toBe(first.hash);
    expect(buildEntry(receivedEvent({ id: eventId(3) }), RECORDED, { seq: 41, hash: "ab".repeat(32) })).toMatchObject({ seq: 42, prevHash: "ab".repeat(32) });
  });

  it("is repeatable, and the recording time leaves the hash alone", () => {
    const entry = buildEntry(receivedEvent(), RECORDED, null);
    expect(buildEntry(receivedEvent(), RECORDED, null)).toEqual(entry);
    const later = buildEntry(receivedEvent(), new Date(RECORDED.getTime() + 60_000), null);
    expect(later.recordedAt).not.toEqual(entry.recordedAt);
    expect(later.hash).toBe(entry.hash);
  });

  it("hashes differently for another event, payload or head", () => {
    const hash = buildEntry(receivedEvent(), RECORDED, null).hash;
    expect(buildEntry(receivedEvent({ id: eventId(2) }), RECORDED, null).hash).not.toBe(hash);
    expect(buildEntry(receivedEvent({ data: { marketId: MARKET_ID, question: "Other?", version: 1 } }), RECORDED, null).hash).not.toBe(hash);
    expect(buildEntry(receivedEvent(), RECORDED, { seq: 1, hash: "cd".repeat(32) }).hash).not.toBe(hash);
  });
});
