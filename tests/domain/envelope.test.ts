import { describe, expect, it } from "vitest";
import { TEXT_MAX_LENGTH, boundedText, isTenantCreated, isUuid, parseReceivedEvent } from "../../src/domain/envelope.js";
import { MAX_JSON_DEPTH } from "../../src/domain/json.js";
import { EVENT_TIME, MARKET_ID, TENANT_A, cloudEvent, eventId } from "../support/harness.js";

const without = (attribute: string): Record<string, unknown> => {
  const event = cloudEvent();
  delete event[attribute];
  return event;
};

describe("parsing a received envelope", () => {
  it("keeps the attributes an entry needs and the data as it came", () => {
    expect(parseReceivedEvent(cloudEvent())).toEqual({
      id: eventId(1),
      type: "si.chance.markets.MarketOpened.v1",
      source: "/chance/markets",
      tenantId: TENANT_A,
      time: EVENT_TIME,
      correlationId: "corr-1",
      causationId: "req-1",
      data: { marketId: MARKET_ID, question: "Will it snow?", version: 1 },
    });
  });

  it("reads the JSON text of a NATS message after JSON.parse", () => {
    expect(parseReceivedEvent(JSON.parse(JSON.stringify(cloudEvent())))?.id).toBe(eventId(1));
  });

  it("lower-cases the tenant id", () => {
    expect(parseReceivedEvent(cloudEvent({ tenantid: TENANT_A.toUpperCase() }))?.tenantId).toBe(TENANT_A);
  });

  it.each(["specversion", "id", "type", "source", "tenantid"])("refuses an event without %s", (attribute) => {
    expect(parseReceivedEvent(without(attribute))).toBeNull();
  });

  it.each([
    [{ specversion: "0.3" }],
    [{ specversion: 1 }],
    [{ id: "" }],
    [{ id: 42 }],
    [{ id: "i".repeat(TEXT_MAX_LENGTH + 1) }],
    [{ id: "nul\u0000" }],
    [{ type: "" }],
    [{ type: null }],
    [{ source: "" }],
    [{ source: { path: "/chance" } }],
    [{ tenantid: "acme" }],
    [{ tenantid: "" }],
    [{ tenantid: 3 }],
    [{ tenantid: `${TENANT_A}'; DROP SCHEMA shared; --` }],
  ])("refuses %j", (overrides) => {
    expect(parseReceivedEvent(cloudEvent(overrides))).toBeNull();
  });

  it.each([[null], [undefined], ["{}"], [1], [[]], [[cloudEvent()]]])("refuses %j, which is not an object", (value) => {
    expect(parseReceivedEvent(value)).toBeNull();
  });

  it("takes an id, type and source of exactly the column limit", () => {
    const longest = "l".repeat(TEXT_MAX_LENGTH);
    expect(parseReceivedEvent(cloudEvent({ id: longest, type: longest, source: longest }))).toMatchObject({ id: longest, type: longest, source: longest });
  });

  it("takes an empty object for missing or null data, and keeps data of any other type as it is", () => {
    expect(parseReceivedEvent(without("data"))?.data).toEqual({});
    expect(parseReceivedEvent(cloudEvent({ data: null }))?.data).toEqual({});
    expect(parseReceivedEvent(cloudEvent({ data: "text" }))?.data).toBe("text");
    expect(parseReceivedEvent(cloudEvent({ data: [1, 2] }))?.data).toEqual([1, 2]);
    expect(parseReceivedEvent(cloudEvent({ data: 0 }))?.data).toBe(0);
    expect(parseReceivedEvent(cloudEvent({ data: false }))?.data).toBe(false);
  });

  it("refuses data jsonb cannot keep, so the message is terminated rather than redelivered for ever", () => {
    expect(parseReceivedEvent(cloudEvent({ data: { note: "a\u0000b" } }))).toBeNull();
    expect(parseReceivedEvent(cloudEvent({ data: { "k\u0000": 1 } }))).toBeNull();
    let deep: unknown = 1;
    for (let level = 0; level <= MAX_JSON_DEPTH + 1; level += 1) deep = { next: deep };
    expect(parseReceivedEvent(cloudEvent({ data: deep }))).toBeNull();
  });

  it("keeps a text that only looks like a NUL escape", () => {
    const text = `{"specversion":"1.0","id":"e","type":"t","source":"s","tenantid":"${TENANT_A}","data":{"note":"\\\\u0000"}}`;
    expect(parseReceivedEvent(JSON.parse(text))?.data).toEqual({ note: "\\u0000" });
  });

  it("reads a time with an offset or with more than milliseconds", () => {
    expect(parseReceivedEvent(cloudEvent({ time: "2026-11-01T11:00:00+01:00" }))?.time).toEqual(EVENT_TIME);
    expect(parseReceivedEvent(cloudEvent({ time: "2026-11-01T10:00:00.987654Z" }))?.time).toEqual(new Date("2026-11-01T10:00:00.987Z"));
  });

  it("keeps the event but takes a null time when the time is missing or not RFC 3339", () => {
    expect(parseReceivedEvent(without("time"))?.time).toBeNull();
    for (const time of ["today", "2026-11-01", "2026-14-40T10:00:00Z", "", 12, null, "2026-11-01 10:00:00Z"]) {
      const event = parseReceivedEvent(cloudEvent({ time }));
      expect(event, String(time)).not.toBeNull();
      expect(event?.time, String(time)).toBeNull();
    }
  });

  it("keeps the event but takes null for a correlation or causation id that is not usable text", () => {
    for (const value of [undefined, "", "c".repeat(TEXT_MAX_LENGTH + 1), 9, null, "nul\u0000"]) {
      const event = parseReceivedEvent(cloudEvent({ correlationid: value, causationid: value }));
      expect(event, String(value)).not.toBeNull();
      expect(event?.correlationId).toBeNull();
      expect(event?.causationId).toBeNull();
    }
  });

  it("records a type and a source nobody has heard of", () => {
    expect(parseReceivedEvent(cloudEvent({ type: "si.chance.later.NewThing.v3", source: "/chance/later" }))).toMatchObject({ type: "si.chance.later.NewThing.v3", source: "/chance/later" });
  });
});

describe("ids and texts", () => {
  it("tell a UUID and usable text from anything else", () => {
    expect(isUuid(TENANT_A)).toBe(true);
    expect(isUuid(TENANT_A.toUpperCase())).toBe(true);
    expect(isUuid("acme")).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(boundedText("t")).toBe("t");
    expect(boundedText("")).toBeNull();
    expect(boundedText("t".repeat(TEXT_MAX_LENGTH + 1))).toBeNull();
    expect(boundedText(1)).toBeNull();
  });
});

describe("TenantCreated", () => {
  it.each(["si.chance.tenants.TenantCreated.v1", "si.chance.tenants.TenantCreated.v2", "si.chance.tenants.TenantCreated.v12"])("is recognised in %s", (type) => {
    expect(isTenantCreated({ type })).toBe(true);
  });

  it.each([
    "si.chance.tenants.MemberJoined.v1",
    "si.chance.payments.TenantCreated.v1",
    "si.chance.tenants.TenantCreated",
    "si.chance.tenants.TenantCreated.v1.more",
    "prefix.si.chance.tenants.TenantCreated.v1",
    "",
  ])("is not %j", (type) => {
    expect(isTenantCreated({ type })).toBe(false);
  });
});
