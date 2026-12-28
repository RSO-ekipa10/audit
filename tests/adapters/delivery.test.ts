import { describe, expect, it } from "vitest";
import { LONG_RETRY_MAX_MS, PATIENT_DELIVERIES, PERSON_EVERY, PERSON_FROM, handleDelivery, retryDelayMs } from "../../src/adapters/events/delivery.js";
import type { Delivery } from "../../src/adapters/events/delivery.js";
import type { ReceivedEvent } from "../../src/domain/envelope.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { recordEventHandler } from "../../src/usecases/record-event.js";
import { MARKET_ID, RecordingLogger, TENANT_A, cloudEvent, createCore, eventId, tenantCreated } from "../support/harness.js";

/** A broker message holding `text`, which records what was done with it. */
function message(text: string, deliveryCount = 1) {
  const done: string[] = [];
  const result: Delivery & { done: string[]; delay?: number; reason?: string } = {
    data: new TextEncoder().encode(text),
    subject: `chance.markets.MarketOpened.${TENANT_A}`,
    traceparent: null,
    deliveryCount,
    done,
    ack: () => done.push("ack"),
    nak: (delayMs) => {
      done.push("nak");
      result.delay = delayMs;
    },
    term: (reason) => {
      done.push("term");
      result.reason = reason;
    },
  };
  return result;
}

const eventText = (overrides: Record<string, unknown> = {}): string => JSON.stringify(cloudEvent(overrides));

describe("the wait before a redelivery", () => {
  it("doubles from one second up to thirty", () => {
    expect([1, 2, 3, 4, 5, 6].map(retryDelayMs)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000]);
    expect(retryDelayMs(PATIENT_DELIVERIES)).toBe(30_000);
    expect(retryDelayMs(0)).toBe(1000);
  });

  it("grows on to ten minutes for an event that keeps failing, to leave time for the others", () => {
    expect([1, 2, 3, 4, 5, 6].map((more) => retryDelayMs(PATIENT_DELIVERIES + more) / 60_000)).toEqual([1, 2, 4, 8, 10, 10]);
    expect(retryDelayMs(100_000)).toBe(LONG_RETRY_MAX_MS);
  });
});

describe("handling a delivery", () => {
  it("acknowledges only after the handler finished, with the parsed event", async () => {
    const msg = message(eventText());
    const seen: ReceivedEvent[] = [];
    const handler = async (event: ReceivedEvent) => {
      await Promise.resolve();
      // Not acknowledged while the handler still runs.
      expect(msg.done).toEqual([]);
      seen.push(event);
    };

    await expect(handleDelivery(msg, handler, new RecordingLogger())).resolves.toBe("acked");

    expect(msg.done).toEqual(["ack"]);
    expect(seen).toEqual([expect.objectContaining({ id: eventId(1), tenantId: TENANT_A, data: { marketId: MARKET_ID, question: "Will it snow?", version: 1 } })]);
  });

  it("asks again later, waiting longer each time, when the handler fails, and never acknowledges", async () => {
    const logger = new RecordingLogger();
    const msg = message(eventText(), 3);
    await expect(handleDelivery(msg, () => Promise.reject(new Error("database down")), logger)).resolves.toBe("retry");
    expect(msg.done).toEqual(["nak"]);
    expect(msg.delay).toBe(4000);
    expect(logger.lines.map((line) => [line.level, line.fields])).toEqual([["warn", expect.objectContaining({ eventId: eventId(1), deliveryCount: 3 })]]);
  });

  it("logs a tenant without a log as information, and asks again the same way", async () => {
    const logger = new RecordingLogger();
    const msg = message(eventText(), 2);
    await expect(handleDelivery(msg, () => Promise.reject(new TenantNotReady(TENANT_A)), logger)).resolves.toBe("retry");
    expect(msg.delay).toBe(2000);
    expect(logger.lines.map((line) => [line.level, line.fields])).toEqual([["info", expect.objectContaining({ tenantId: TENANT_A })]]);
  });

  it("calls a person about once an hour for an event that keeps failing, whatever the reason", async () => {
    for (const error of [new Error("database down"), new TenantNotReady(TENANT_A)]) {
      const logger = new RecordingLogger();
      for (let count = 1; count <= PERSON_FROM + 2 * PERSON_EVERY + 1; count += 1) {
        const msg = message(eventText(), count);
        await expect(handleDelivery(msg, () => Promise.reject(error), logger)).resolves.toBe("retry");
        expect(msg.done).toEqual(["nak"]);
      }
      const calls = logger.lines.filter((line) => line.level === "error");
      expect(calls.map((line) => line.fields)).toEqual(
        [PERSON_FROM, PERSON_FROM + PERSON_EVERY, PERSON_FROM + 2 * PERSON_EVERY].map((deliveryCount) => expect.objectContaining({ needsPerson: true, eventId: eventId(1), tenantId: TENANT_A, deliveryCount }) as object),
      );
    }
    const waited = (deliveries: number) => Array.from({ length: deliveries - 1 }, (_, index) => retryDelayMs(index + 1)).reduce((sum, ms) => sum + ms, 0) / 60_000;
    expect(waited(PERSON_FROM)).toBeGreaterThan(50);
    expect(waited(PERSON_FROM)).toBeLessThan(65);
    expect(waited(PERSON_FROM + PERSON_EVERY) - waited(PERSON_FROM)).toBe(60);
  });

  it.each([
    ["no JSON", "{ not json", "no JSON"],
    ["a JSON list", JSON.stringify([cloudEvent()]), "no CloudEvent"],
    ["a CloudEvent without a tenant", eventText({ tenantid: undefined }), "no CloudEvent"],
  ])("terminates %s without logging the body", async (_what, text, reason) => {
    const logger = new RecordingLogger();
    const msg = message(text);
    let handled = false;

    await expect(
      handleDelivery(
        msg,
        () => {
          handled = true;
          return Promise.resolve();
        },
        logger,
      ),
    ).resolves.toBe("dropped");

    expect(handled).toBe(false);
    expect(msg.done).toEqual(["term"]);
    expect(msg.reason).toContain(reason);
    expect(logger.lines).toEqual([{ level: "error", fields: { needsPerson: true, subject: msg.subject }, message: expect.stringContaining(reason) as string }]);
  });

  it("acknowledges an event of a type nobody knows like any other", async () => {
    const core = createCore();
    await core.record(tenantCreated(TENANT_A, 1));
    const msg = message(eventText({ id: eventId(2), type: "si.chance.later.NewThing.v1", data: { anything: true } }));

    await expect(handleDelivery(msg, recordEventHandler(core.deps, "audit-markets"), core.events)).resolves.toBe("acked");
    expect((await core.useCases.listEntries(TENANT_A, {})).items[0]).toMatchObject({ seq: 2, eventType: "si.chance.later.NewThing.v1" });
  });

  it("asks again for an event that comes before its tenant's TenantCreated, and records it once that is in", async () => {
    const core = createCore();
    const handler = recordEventHandler(core.deps, "audit-markets");
    const early = message(eventText({ id: eventId(2) }));
    await expect(handleDelivery(early, handler, core.events)).resolves.toBe("retry");

    await core.record(tenantCreated(TENANT_A, 1));
    const again = message(eventText({ id: eventId(2) }), 2);
    await expect(handleDelivery(again, handler, core.events)).resolves.toBe("acked");
    expect((await core.useCases.listEntries(TENANT_A, {})).items.map((entry) => entry.seq)).toEqual([2, 1]);
  });
});
