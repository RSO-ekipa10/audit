import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { trace } from "@opentelemetry/api";
import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorType, inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing, TracingOptions } from "../../src/adapters/tracing/tracing.js";
import { RecordingLogger } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";

// The module on an application of a few routes that listens on a port: spans are read where they arrive, in a small
// store on another one, so whatever a library adds by itself is seen too.

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;
const NOT_SAMPLED = `00-${TRACE}-${CALLER}-00`;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Another service that keeps the headers it was asked with. */
async function neighbour(answer: RequestListener = (_request, response) => response.end("{}")) {
  const asked: { url: string | undefined; traceparent: string | undefined }[] = [];
  const server = createServer((request, response) => {
    asked.push({ url: request.url, traceparent: request.headers["traceparent"] as string | undefined });
    answer(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { asked, port, url: `http://127.0.0.1:${port}` };
}

async function store() {
  const started = await startTraceStore();
  cleanups.push(() => started.close());
  return started;
}

/** The tracing and an application whose handlers call `neighbourUrl`. `ask` is a fetch to it, outside any trace. */
async function traced(endpoint: string | null, neighbourUrl = "http://127.0.0.1:1", options: Partial<TracingOptions> = {}) {
  const logger = new RecordingLogger();
  const tenantOf = (request: FastifyRequest) => (request.headers["x-test-tenant"] as string | undefined) ?? null;
  const tracing: Tracing = await startTracing({ service: "things", version: "c0ffee", endpoint, tenantOf, logger, sendEveryMs: 20, ...options });
  let stopped: Promise<void> | null = null;
  const stop = () => (stopped ??= tracing.stop());
  cleanups.push(stop);

  const app = Fastify({ ...tracing.fastifyOptions, logger: false });
  tracing.attach(app);
  app.get("/health/live", () => ({ status: "up" }));
  app.get("/v1/things/:id", () => ({ ok: true }));
  app.post("/v1/things/:id/use", () => ({ active: trace.getActiveSpan()?.spanContext().spanId ?? null }));
  app.get("/v1/gone", (_request, reply) => reply.code(410).send({}));
  app.get("/v1/broken", () => {
    throw new Error("invalid input syntax for type uuid: ana@example.com");
  });
  app.get("/v1/slow", async () => {
    await pause(300);
    return {};
  });
  app.get("/v1/asks", async (request) => {
    const { path = "/", ms = 2000, cancel } = request.query as { path?: string; ms?: number; cancel?: string };
    const response = await fetch(`${neighbourUrl}${path}`, { signal: AbortSignal.timeout(Number(ms)), headers: { authorization: "Bearer secret-token" } }).catch(() => null);
    if (cancel === undefined) await response?.text();
    else await response?.body?.cancel();
    return { status: response?.status ?? null };
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => app.close());
  const { port } = app.server.address() as AddressInfo;
  const ask = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
  return { ask, port, logger, stop };
}

describe("the span of a request", () => {
  it("has the route's template, the status and the tenant, and nothing else; the resource says which service in which version", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url);

    await ask("/v1/things/private-id-1?email=ana@example.com", { headers: { "x-test-tenant": "acme", authorization: "Bearer secret-token", cookie: "session=secret-cookie" } });
    await stop();

    expect(traces.spans()).toEqual([
      {
        name: "GET /v1/things/:id",
        kind: "server",
        traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
        spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
        parentSpanId: null,
        attributes: { "http.request.method": "GET", "http.route": "/v1/things/:id", "http.response.status_code": 200, "tenant.id": "acme" },
        failed: false,
      },
    ]);
    expect(traces.resources()).toEqual([expect.objectContaining({ "service.name": "things", "service.version": "c0ffee" })]);
    expect(traces.raw()).not.toMatch(/private-id|example\.com|secret/);
  });

  it("continues the caller's trace", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url);

    await ask("/v1/things/1", { headers: { traceparent: TRACEPARENT } });
    await stop();

    expect(traces.spans()).toEqual([expect.objectContaining({ traceId: TRACE, parentSpanId: CALLER })]);
  });

  it("starts a new trace for a traceparent that is none", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url);

    await ask("/v1/things/1", { headers: { traceparent: "00-ana@example.com-1-01" } });
    await stop();

    expect(traces.spans()).toEqual([expect.objectContaining({ name: "GET /v1/things/:id", parentSpanId: null })]);
    expect(traces.raw()).not.toContain("example.com");
  });

  it("fails with a 5xx, without the error's message, and not with a 4xx", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url);

    await ask("/v1/broken");
    await ask("/v1/gone");
    await stop();

    expect(traces.spans()).toEqual([
      expect.objectContaining({ name: "GET /v1/broken", failed: true, attributes: expect.objectContaining({ "error.type": "500" }) }),
      expect.objectContaining({ name: "GET /v1/gone", failed: false, attributes: expect.not.objectContaining({ "error.type": expect.anything() }) }),
    ]);
    expect(traces.raw()).not.toMatch(/uuid|example\.com/);
  });

  it("does not fail with a 5xx that was meant, and still has its status", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url, undefined, { refusedOnPurpose: ({ headers }) => headers["x-test-refused"] !== undefined });

    await ask("/v1/broken", { headers: { "x-test-refused": "yes" } });
    await ask("/v1/broken");
    await stop();

    expect(traces.spans().map(({ failed, attributes }) => [failed, attributes["http.response.status_code"], attributes["error.type"]])).toEqual([
      [false, 500, undefined],
      [true, 500, "500"],
    ]);
  });

  it("is named by its method alone when no route matches", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url);

    expect((await ask("/nowhere/private-id-2?x=private-id-3")).status).toBe(404);
    await stop();

    expect(traces.spans()).toEqual([expect.objectContaining({ name: "GET", attributes: { "http.request.method": "GET", "http.response.status_code": 404 } })]);
    expect(traces.raw()).not.toContain("private-id");
  });

  it("ends for a caller that hung up before the answer", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url);

    await expect(ask("/v1/slow", { signal: AbortSignal.timeout(50) })).rejects.toThrow();
    await vi.waitFor(() => expect(traces.spans()).toHaveLength(1), 5000);
    await stop();

    expect(traces.spans()).toEqual([expect.objectContaining({ name: "GET /v1/slow", failed: true, attributes: { "http.request.method": "GET", "http.route": "/v1/slow", "error.type": "aborted" } })]);
  });

  it("is still the active one after a body that came later than the headers", async () => {
    const traces = await store();
    const { port, stop } = await traced(traces.url);

    const socket = connect(port, "127.0.0.1");
    let answer = "";
    socket.on("data", (chunk: Buffer) => (answer += chunk.toString()));
    socket.write("POST /v1/things/1/use HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: 8\r\n\r\n");
    await pause(50);
    socket.write('{"a":');
    await pause(20);
    socket.write("12}");
    await new Promise((resolve) => socket.once("close", resolve));
    await stop();

    const [span] = traces.spans();
    expect(answer).toContain(`{"active":"${span?.spanId}"}`);
  });

  it("is not made for the probes", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url);

    expect((await ask("/health/live")).status).toBe(200);
    await stop();

    expect(traces.spans()).toEqual([]);
  });

  it("survives a tenantOf that throws", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url, undefined, {
      tenantOf: () => {
        throw new Error("no caller on this request");
      },
    });

    expect((await ask("/v1/things/1")).status).toBe(200);
    await stop();

    expect(traces.spans()).toHaveLength(1);
  });

  it("is not kept when the caller's sampled flag says no, and the flag goes on", async () => {
    const [traces, other] = [await store(), await neighbour()];
    const { ask, stop } = await traced(traces.url, other.url);

    await ask("/v1/asks", { headers: { traceparent: NOT_SAMPLED } });
    await stop();

    expect(traces.spans()).toEqual([]);
    expect(other.asked[0]?.traceparent).toMatch(new RegExp(`^00-${TRACE}-[0-9a-f]{16}-00$`));
  });
});

describe("the span of an outgoing call", () => {
  it("is a child of the request's, has the host and the status, and is the parent of what the other side does", async () => {
    const [traces, other] = [await store(), await neighbour()];
    const { ask, stop } = await traced(traces.url, other.url);

    await ask(`/v1/asks?path=${encodeURIComponent("/admin/users/private-id-1?search=ana@example.com")}`);
    await stop();

    const [call, request] = traces.spans();
    expect(call).toEqual({
      name: "GET 127.0.0.1",
      kind: "client",
      traceId: request?.traceId,
      spanId: expect.any(String),
      parentSpanId: request?.spanId,
      attributes: { "http.request.method": "GET", "server.address": "127.0.0.1", "server.port": other.port, "http.response.status_code": 200 },
      failed: false,
    });
    expect(other.asked).toEqual([{ url: "/admin/users/private-id-1?search=ana@example.com", traceparent: `00-${call?.traceId}-${call?.spanId}-01` }]);
    expect(traces.raw()).not.toMatch(/private-id|example\.com|secret-token|admin/);
  });

  it.each([
    ["an answer of 500", "/", (_request, response) => response.writeHead(500).end("{}"), { status: 500, type: "500" }],
    ["a call that takes too long", "/&ms=60", () => undefined, { status: null, type: "TimeoutError" }],
    ["a connection that breaks", "/", (request) => request.socket.destroy(), { status: null, type: "UND_ERR_SOCKET" }],
  ] satisfies [string, string, RequestListener, { status: number | null; type: string }][])("fails with %s", async (_what, path, answer, { status, type }) => {
    const [traces, other] = [await store(), await neighbour(answer)];
    const { ask, stop } = await traced(traces.url, other.url);

    expect(await (await ask(`/v1/asks?path=${path}`)).json()).toEqual({ status });
    await stop();

    expect(traces.spans()[0]).toMatchObject({ kind: "client", failed: true, attributes: { "error.type": type } });
  });

  it("fails when nobody listens", async () => {
    const [traces, gone] = [await store(), await startTraceStore()];
    await gone.close();
    const { ask, stop } = await traced(traces.url, gone.url);

    await ask("/v1/asks");
    await stop();

    expect(traces.spans()[0]).toMatchObject({ kind: "client", failed: true, attributes: { "error.type": "ECONNREFUSED" } });
  });

  it("does not fail when the caller has no use for the body", async () => {
    const other = await neighbour((_request, response) => void response.writeHead(200).write("the first part, and then nothing"));
    const traces = await store();
    const { ask, stop } = await traced(traces.url, other.url);

    expect(await (await ask("/v1/asks?cancel=1")).json()).toEqual({ status: 200 });
    await stop();

    expect(traces.spans()[0]).toMatchObject({ kind: "client", failed: false });
  });

  it("is not made outside a trace, and no header is sent then", async () => {
    const [traces, other] = [await store(), await neighbour()];
    const { stop } = await traced(traces.url);

    await (await fetch(other.url)).text();
    await stop();

    expect(traces.spans()).toEqual([]);
    expect(other.asked).toEqual([{ url: "/", traceparent: undefined }]);
  });
});

describe("inSpan", () => {
  it("starts a trace of its own outside a request, whose calls belong to it, and marks what failed", async () => {
    const [traces, other] = [await store(), await neighbour()];
    const { stop } = await traced(traces.url);

    await inSpan("sync", {}, async () => (await fetch(other.url)).text());
    await expect(inSpan("sync", {}, () => Promise.reject(Object.assign(new Error("ana@example.com"), { code: "23505" })))).rejects.toThrow("ana@example.com");
    await stop();

    const [call, sync, failed] = traces.spans();
    expect(sync).toMatchObject({ name: "sync", parentSpanId: null, failed: false });
    expect(call).toMatchObject({ kind: "client", traceId: sync?.traceId, parentSpanId: sync?.spanId });
    expect(failed).toMatchObject({ name: "sync", failed: true, attributes: { "error.type": "23505" } });
    expect(traces.raw()).not.toContain("example.com");
  });

  it.each([
    [Object.assign(new Error("m"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
    [Object.assign(new Error("m"), { code: "ana@example.com" }), "Error"],
    [new DOMException("m", "TimeoutError"), "TimeoutError"],
    ["ana@example.com", "unknown"],
    [null, "unknown"],
  ])("tells of an error only its code or its class: %s", (error, type) => {
    expect(errorType(error)).toBe(type);
  });
});

describe("without an address for the traces", () => {
  it("hands the caller's trace on as it came, sends nothing and says nothing", async () => {
    const other = await neighbour();
    const { ask, logger } = await traced(null, other.url);

    expect(await (await ask("/v1/asks", { headers: { traceparent: TRACEPARENT } })).json()).toEqual({ status: 200 });
    expect(await (await ask("/v1/asks")).json()).toEqual({ status: 200 });

    expect(other.asked.map(({ traceparent }) => traceparent)).toEqual([TRACEPARENT, undefined]);
    expect(logger.lines).toEqual([]);
  });

  it("starts no timer", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const before = timers();
    await traced(null);
    expect(timers()).toBe(before);
  });
});

describe("a store for the traces that fails", () => {
  it("is one line in the log when it goes and one when it is back, however many batches it misses", async () => {
    const traces = await store();
    const { ask, logger } = await traced(traces.url);
    traces.behave("refuse");

    for (let n = 0; n < 4; n += 1) {
      expect((await ask("/v1/things/1")).status).toBe(200);
      await pause(40);
    }
    await vi.waitFor(() => expect(logger.lines).toHaveLength(1), 5000);
    traces.behave("accept");
    await vi.waitFor(async () => {
      await ask("/v1/things/1");
      expect(logger.lines).toHaveLength(2);
    }, 5000);

    expect(logger.lines).toEqual([
      { level: "warn", fields: { err: expect.any(Error) }, message: "The traces cannot be sent; until they can, they are dropped" },
      { level: "info", fields: { lostSpans: expect.any(Number) }, message: "The traces are sent again" },
    ]);
  });

  it("is reported outside the trace of whichever request started the batch", async () => {
    const traces = await store();
    traces.behave("refuse");
    const active: unknown[] = [];
    const note = () => active.push(trace.getActiveSpan());
    const { ask } = await traced(traces.url, undefined, { logger: { info: note, warn: note } });

    await ask("/v1/things/1");

    await vi.waitFor(() => expect(active).toEqual([undefined]), 3000);
  });

  it("holds up neither a request nor the end of the service when it takes everything and says nothing", async () => {
    const traces = await store();
    const { ask, stop } = await traced(traces.url);
    traces.behave("hang");

    const at = performance.now();
    for (let n = 0; n < 20; n += 1) expect((await ask("/v1/things/1")).status).toBe(200);
    expect(performance.now() - at).toBeLessThan(1500);

    const stopping = performance.now();
    await expect(stop()).resolves.toBeUndefined();
    expect(performance.now() - stopping).toBeLessThan(3000);
  });

  it("does not make the end fail when nobody listens at its address", async () => {
    const gone = await startTraceStore();
    await gone.close();
    const { ask, stop } = await traced(gone.url);

    expect((await ask("/v1/things/1")).status).toBe(200);
    await expect(stop()).resolves.toBeUndefined();
  });
});
