import { trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processInTrace } from "../../src/adapters/tracing/consumed.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { RecordingLogger } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const PUBLISHER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${PUBLISHER}-01`;

const message = (traceparent: string | null = TRACEPARENT) => ({ subject: "chance.things.ThingMade.acme", traceparent });
const EVENT = { id: "evt-1", type: "si.chance.things.ThingMade.v1" };

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
const start = async (endpoint: string | null) => {
  tracing = await startTracing({ service: "things", version: "test", endpoint, tenantOf: () => null, logger: new RecordingLogger() });
};
beforeEach(async () => {
  store = await startTraceStore();
  await start(store.url);
});
afterEach(async () => {
  await tracing.stop();
  await store.close();
});

describe("the handling of a consumed message", () => {
  it("is a span in the trace of the message, with what the publisher's span says about it, and the parent of the work", async () => {
    const result = await processInTrace(message(), async (handling) => {
      handling.event(EVENT);
      await inSpan("work", {}, () => Promise.resolve());
      return "done";
    });
    await tracing.stop();

    expect(result).toBe("done");
    const [work, handled] = store.spans();
    expect(handled).toEqual({
      name: "process si.chance.things.ThingMade.v1",
      kind: "consumer",
      traceId: TRACE,
      spanId: expect.any(String),
      parentSpanId: PUBLISHER,
      attributes: {
        "messaging.system": "nats",
        "messaging.operation.name": "process",
        "messaging.operation.type": "process",
        "messaging.destination.name": "chance.things.ThingMade.acme",
        "messaging.message.id": "evt-1",
      },
      failed: false,
    });
    expect(work).toMatchObject({ name: "work", traceId: TRACE, parentSpanId: handled?.spanId });
  });

  it("is a span for each delivery, and one that is given back is marked with the class of the error, not its message", async () => {
    await processInTrace(message(), (handling) => {
      handling.event(EVENT);
      handling.failed(new TypeError("no thing for ana@example.com"));
      return Promise.resolve();
    });
    await processInTrace(message(), (handling) => Promise.resolve(handling.event(EVENT)));
    await tracing.stop();

    const [first, second] = store.spans();
    expect(first).toMatchObject({ parentSpanId: PUBLISHER, failed: true, attributes: { "error.type": "TypeError", "messaging.message.id": "evt-1" } });
    expect(second).toMatchObject({ parentSpanId: PUBLISHER, failed: false, attributes: expect.not.objectContaining({ "error.type": expect.anything() }) });
    expect(second?.spanId).not.toBe(first?.spanId);
    expect(store.raw()).not.toContain("example.com");
  });

  it("is named without a type when there is no event in the message, and fails with the work", async () => {
    await expect(processInTrace(message(), () => Promise.reject(new RangeError("ana@example.com")))).rejects.toThrow(RangeError);
    await tracing.stop();

    expect(store.spans()).toEqual([expect.objectContaining({ name: "process", failed: true, attributes: expect.objectContaining({ "error.type": "RangeError" }) })]);
    expect(store.raw()).not.toContain("example.com");
  });

  it.each([
    ["no header", null],
    ["an empty one", ""],
    ["one that is no trace", "00-ana@example.com-1-01"],
    ["one without a trace id", `00-${"0".repeat(32)}-${PUBLISHER}-01`],
  ])("has no span with %s, and works all the same", async (_case, traceparent) => {
    const work = processInTrace(message(traceparent), async (handling) => {
      handling.event(EVENT);
      handling.failed(new Error("given back"));
      await Promise.resolve();
      return trace.getActiveSpan();
    });
    await expect(work).resolves.toBeUndefined();
    await tracing.stop();

    expect(store.spans()).toEqual([]);
  });

  it("has no span when the trace is not kept, or when the service sends none, and still belongs to the trace", async () => {
    const context = () => Promise.resolve(trace.getActiveSpan()?.spanContext());

    await expect(processInTrace(message(`00-${TRACE}-${PUBLISHER}-00`), context)).resolves.toMatchObject({ traceId: TRACE, traceFlags: 0 });
    await tracing.stop();
    await start(null);
    await expect(processInTrace(message(), context)).resolves.toMatchObject({ traceId: TRACE, spanId: PUBLISHER, traceFlags: 1 });

    expect(store.spans()).toEqual([]);
  });
});
