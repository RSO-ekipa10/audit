import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { JWTVerifyGetKey } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CLIENT_CLOSED_REQUEST, METRICS_PATH, NO_TENANT, UNMATCHED_ROUTE, createMetrics, startMetricsServer } from "../../src/adapters/metrics/metrics.js";
import type { Metrics, MetricsOptions, MetricsServer } from "../../src/adapters/metrics/metrics.js";
import { authenticate, tenantOfRequest } from "../../src/web/auth.js";
import { registerProblemHandlers } from "../../src/web/problems.js";
import { parseSamples, requestsCounted, scraped } from "../support/metrics.js";
import { AUDIENCE, ISSUER, createTestKeys } from "../support/tokens.js";
import type { TokenOptions } from "../support/tokens.js";

// The module on an application of a few routes, with the service's real token check in front of some of them: the
// tenant label has to come from a token that was really verified.

let keys: Awaited<ReturnType<typeof createTestKeys>>;
beforeAll(async () => {
  keys = await createTestKeys();
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const bearer = async (options: TokenOptions = {}) => ({ authorization: `Bearer ${await keys.sign(options)}` });

const open: FastifyInstance[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((app) => app.close()));
});

function application(options: { tenantOf?: MetricsOptions["tenantOf"]; getKey?: JWTVerifyGetKey } = {}): { metrics: Metrics; app: FastifyInstance } {
  const metrics = createMetrics({ tenantOf: options.tenantOf ?? tenantOfRequest, version: "c0ffee" });
  const app = Fastify({ logger: false });
  open.push(app);
  app.decorateRequest("auth", null);
  metrics.attach(app);
  registerProblemHandlers(app);
  const checked = { onRequest: authenticate({ issuer: ISSUER, audience: AUDIENCE, getKey: options.getKey ?? keys.getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" }) };
  app.get("/open", () => ({ ok: true }));
  app.get("/v1/things/:id", checked, () => ({ ok: true }));
  app.post("/v1/things", checked, (_request, reply) => reply.code(201).send({ ok: true }));
  app.get("/v1/lost/:id", (_request, reply) => reply.code(404).send({ lost: true }));
  app.get("/v1/broken", () => {
    throw new Error("the handler failed");
  });
  app.get("/v1/slow", async () => {
    await pause(60);
    return { ok: true };
  });
  return { metrics, app };
}

describe("http_requests_total", () => {
  it("counts a request under its method, the template of its route, its status code and the tenant of its token", async () => {
    const { metrics, app } = application();

    const response = await app.inject({ method: "GET", url: "/v1/things/41", headers: await bearer({ organization: ["acme"], roles: ["trader"] }) });

    expect(response.statusCode).toBe(200);
    expect(await scraped(metrics.registry, "http_requests_total")).toEqual([
      { name: "http_requests_total", labels: { method: "GET", route: "/v1/things/:id", status_code: "200", tenant: "acme" }, value: 1 },
    ]);
  });

  it("adds the requests with the same labels up in one series", async () => {
    const { metrics, app } = application();
    for (const id of ["1", "2", "3"]) await app.inject({ method: "GET", url: `/v1/things/${id}`, headers: await bearer({ organization: ["acme"] }) });

    const series = await scraped(metrics.registry, "http_requests_total");
    expect(series).toHaveLength(1);
    expect(series[0]?.value).toBe(3);
  });

  it("keeps ids, raw paths and query strings out of every label", async () => {
    const { metrics, app } = application();
    await app.inject({ method: "GET", url: "/v1/things/private-id-1?note=private-id-2", headers: await bearer({ organization: ["acme"] }) });
    await app.inject({ method: "GET", url: "/nowhere/private-id-3?also=private-id-4" });

    expect(await metrics.registry.metrics()).not.toContain("private-id");
  });

  it("counts a path that no route matches as unmatched, with its 404", async () => {
    const { metrics, app } = application();

    expect((await app.inject({ method: "GET", url: METRICS_PATH })).statusCode).toBe(404);

    expect(await scraped(metrics.registry, "http_requests_total")).toEqual([
      { name: "http_requests_total", labels: { method: "GET", route: UNMATCHED_ROUTE, status_code: "404", tenant: NO_TENANT }, value: 1 },
    ]);
  });

  it("keeps the template when a matched route answers 404 itself", async () => {
    const { metrics, app } = application();
    await app.inject({ method: "GET", url: "/v1/lost/7" });

    expect(await requestsCounted(metrics.registry, { route: "/v1/lost/:id", status_code: "404" })).toBe(1);
    expect(await requestsCounted(metrics.registry, { route: UNMATCHED_ROUTE })).toBe(0);
  });

  it("counts errors by their status code: 401 without a token, 500 from a handler that throws", async () => {
    const { metrics, app } = application();
    await app.inject({ method: "POST", url: "/v1/things", headers: await bearer({ organization: ["acme"] }), payload: {} });
    await app.inject({ method: "POST", url: "/v1/things", payload: {} });
    await app.inject({ method: "GET", url: "/v1/broken" });

    expect(await requestsCounted(metrics.registry, { method: "POST", route: "/v1/things", status_code: "201", tenant: "acme" })).toBe(1);
    expect(await requestsCounted(metrics.registry, { method: "POST", route: "/v1/things", status_code: "401", tenant: NO_TENANT })).toBe(1);
    expect(await requestsCounted(metrics.registry, { method: "GET", route: "/v1/broken", status_code: "500", tenant: NO_TENANT })).toBe(1);
  });
});

describe("the tenant label", () => {
  it("separates the tenants of verified tokens", async () => {
    const { metrics, app } = application();
    for (const organization of ["acme", "globex", "globex"]) {
      await app.inject({ method: "GET", url: "/v1/things/1", headers: await bearer({ organization: [organization] }) });
    }

    expect(await requestsCounted(metrics.registry, { tenant: "acme" })).toBe(1);
    expect(await requestsCounted(metrics.registry, { tenant: "globex" })).toBe(2);
  });

  it("is none for a verified token that names no organization", async () => {
    const { metrics, app } = application();

    expect((await app.inject({ method: "GET", url: "/v1/things/1", headers: await bearer({ roles: ["platform-admin"] }) })).statusCode).toBe(200);

    expect(await requestsCounted(metrics.registry, { status_code: "200", tenant: NO_TENANT })).toBe(1);
  });

  it("is none for a token the service turned down, whatever organization it claims", async () => {
    const { metrics, app } = application();
    const turnedDown = [
      { authorization: `Bearer ${await keys.signWithOtherKey({ organization: ["acme"] })}` },
      await bearer({ organization: ["acme"], expiresIn: -30 }),
      await bearer({ organization: ["acme"], audience: "someone-else" }),
      await bearer({ organization: ["acme"], issuer: "http://elsewhere.example/realms/chance" }),
    ];
    for (const headers of turnedDown) await app.inject({ method: "GET", url: "/v1/things/1", headers });

    expect(await requestsCounted(metrics.registry, { status_code: "401", tenant: NO_TENANT })).toBe(4);
    expect(await requestsCounted(metrics.registry, { tenant: "acme" })).toBe(0);
  });

  it("is none on a route that checks no token, even for a request that carries a good one", async () => {
    const { metrics, app } = application();
    await app.inject({ method: "GET", url: "/open", headers: await bearer({ organization: ["acme"] }) });

    expect(await requestsCounted(metrics.registry, { route: "/open", tenant: NO_TENANT })).toBe(1);
  });

  it("takes nothing from headers, the query or the body", async () => {
    const { metrics, app } = application();
    await app.inject({ method: "GET", url: "/open?tenant=acme&tenantId=acme", headers: { "x-tenant-id": "acme", "x-tenant": "acme", tenant: "acme" } });
    await app.inject({ method: "POST", url: "/v1/things", headers: { "x-tenant-id": "acme" }, payload: { tenant: "acme", tenantId: "acme" } });

    expect(await metrics.registry.metrics()).not.toContain("acme");
    expect(await requestsCounted(metrics.registry, { tenant: NO_TENANT })).toBe(2);
  });

  it.each<[string, MetricsOptions["tenantOf"]]>([
    ["null", () => null],
    ["undefined", () => undefined],
    ["an empty string", () => ""],
    [
      "an error",
      () => {
        throw new Error("no caller on this request");
      },
    ],
  ])("is none when the service answers %s for the tenant, and the request is still counted", async (_what, tenantOf) => {
    const { metrics, app } = application({ tenantOf });

    expect((await app.inject({ method: "GET", url: "/open" })).statusCode).toBe(200);

    expect(await requestsCounted(metrics.registry, { route: "/open", tenant: NO_TENANT })).toBe(1);
  });
});

describe("http_request_duration_seconds", () => {
  it("observes each request once, in prom-client's default buckets, with its method, route and status code", async () => {
    const { metrics, app } = application();
    await app.inject({ method: "GET", url: "/open" });

    const labels = { method: "GET", route: "/open", status_code: "200" };
    expect(await scraped(metrics.registry, "http_request_duration_seconds_count")).toEqual([{ name: "http_request_duration_seconds_count", labels, value: 1 }]);
    const buckets = await scraped(metrics.registry, "http_request_duration_seconds_bucket", labels);
    expect(buckets.map((bucket) => bucket.labels["le"])).toEqual(["0.005", "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1", "2.5", "5", "10", "+Inf"]);
    expect(buckets.at(-1)?.value).toBe(1);
  });

  it("puts all tenants into the same series", async () => {
    const { metrics, app } = application();
    for (const organization of ["acme", "globex"]) await app.inject({ method: "GET", url: "/v1/things/1", headers: await bearer({ organization: [organization] }) });

    expect((await scraped(metrics.registry, "http_requests_total")).map(({ labels }) => labels["tenant"])).toEqual(["acme", "globex"]);
    expect((await scraped(metrics.registry, "http_request_duration_seconds_count")).map(({ value }) => value)).toEqual([2]);
  });

  it("measures in seconds: a request of 60 ms lands above the 50 ms bucket", async () => {
    const { metrics, app } = application();
    await app.inject({ method: "GET", url: "/v1/slow" });

    const [sum] = await scraped(metrics.registry, "http_request_duration_seconds_sum", { route: "/v1/slow" });
    // A timer may fire a millisecond or two early.
    expect(sum?.value).toBeGreaterThanOrEqual(0.055);
    expect(sum?.value).toBeLessThan(5);
    const bucket = async (le: string) => (await scraped(metrics.registry, "http_request_duration_seconds_bucket", { route: "/v1/slow", le }))[0]?.value;
    expect(await bucket("0.05")).toBe(0);
    expect(await bucket("+Inf")).toBe(1);
  });

  it("starts with the request, so the time the token check takes is inside", async () => {
    const slowKeys: JWTVerifyGetKey = async (header, token) => {
      await pause(60);
      return keys.getKey(header, token);
    };
    const { metrics, app } = application({ getKey: slowKeys });

    expect((await app.inject({ method: "GET", url: "/v1/things/1", headers: await bearer({ organization: ["acme"] }) })).statusCode).toBe(200);

    const [sum] = await scraped(metrics.registry, "http_request_duration_seconds_sum", { route: "/v1/things/:id" });
    expect(sum?.value).toBeGreaterThanOrEqual(0.055);
  });
});

describe("a request whose client hung up", () => {
  /** The service on a real port, with a handler at /v1/work that waits for finish(). */
  async function listening() {
    const { metrics, app } = application();
    const waiting: (() => void)[] = [];
    const work = () => new Promise((resolve) => waiting.push(() => resolve({ done: true })));
    app.get("/v1/work", work);
    app.post("/v1/work", work);
    app.get("/v1/big", () => "x".repeat(50_000_000));
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const send = async (head: string[], body = "") => {
      const socket = connect(port, "127.0.0.1");
      await once(socket, "connect");
      socket.write([...head, "host: x", "", body].join("\r\n"));
      return socket;
    };
    const count = () => scraped(metrics.registry, "http_requests_total");
    return { metrics, waiting, finish: () => waiting.splice(0).forEach((end) => end()), send, count };
  }

  const JSON_BODY = ["content-type: application/json", "content-length: 7"];

  it.each([
    ["GET", ["GET /v1/work HTTP/1.1"], ""],
    // Its body has been read, so Fastify's onRequestAbort never comes.
    ["POST", ["POST /v1/work HTTP/1.1", ...JSON_BODY], '{"a":1}'],
  ])("is counted once as 499 with the time it waited, though the handler of the %s still answers", async (method, head, body) => {
    const { metrics, waiting, finish, send, count } = await listening();
    const socket = await send(head, body);
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    await pause(60);
    expect(await count()).toEqual([]);

    socket.destroy();
    await vi.waitFor(async () => expect(await count()).toHaveLength(1));
    finish();
    await pause(50);

    const labels = { method, route: "/v1/work", status_code: String(CLIENT_CLOSED_REQUEST) };
    expect(await count()).toEqual([{ name: "http_requests_total", labels: { ...labels, tenant: NO_TENANT }, value: 1 }]);
    const [sum] = await scraped(metrics.registry, "http_request_duration_seconds_sum", labels);
    expect(sum?.value).toBeGreaterThanOrEqual(0.055);
    expect((await scraped(metrics.registry, "http_request_duration_seconds_count")).map(({ value }) => value)).toEqual([1]);
  });

  it("is counted under the tenant of its checked token, also when only half of its body came", async () => {
    const { send, count } = await listening();
    const { authorization } = await bearer({ organization: ["acme"] });
    const socket = await send(["POST /v1/things HTTP/1.1", `authorization: ${authorization}`, ...JSON_BODY], '{"a"');
    await pause(100);

    socket.destroy();

    await vi.waitFor(async () =>
      expect(await count()).toEqual([{ name: "http_requests_total", labels: { method: "POST", route: "/v1/things", status_code: "499", tenant: "acme" }, value: 1 }]),
    );
  });

  it("keeps its status when the service had answered and only the way out was cut", async () => {
    const { send, count } = await listening();
    const socket = await send(["GET /v1/big HTTP/1.1"]);
    await once(socket, "readable");

    socket.destroy();

    await vi.waitFor(async () => expect((await count()).map(({ labels, value }) => [labels["status_code"], value])).toEqual([["200", 1]]));
  });

  it("does not make an answered request count twice when the connection closes after it", async () => {
    const { send, count } = await listening();
    const socket = await send(["GET /open HTTP/1.1"]);
    await once(socket, "data");
    socket.destroy();
    await once(socket, "close");
    await pause(50);

    expect((await count()).map(({ labels, value }) => [labels["status_code"], value])).toEqual([["200", 1]]);
  });
});

describe("a request that a hook refuses before the metrics see it", () => {
  it("is counted all the same, once", async () => {
    const metrics = createMetrics({ tenantOf: tenantOfRequest, version: "c0ffee" });
    const app = Fastify({ logger: false });
    open.push(app);
    app.addHook("onRequest", (_request, reply) => reply.code(503).send({ busy: true }));
    metrics.attach(app);
    app.get("/open", () => ({ ok: true }));

    expect((await app.inject({ method: "GET", url: "/open" })).statusCode).toBe(503);

    expect((await scraped(metrics.registry, "http_requests_total")).map(({ labels, value }) => [labels["status_code"], value])).toEqual([["503", 1]]);
  });
});

describe("the registry", () => {
  it("holds prom-client's process metrics beside the two request metrics", async () => {
    const text = await application().metrics.registry.metrics();

    expect(text).toContain("# TYPE http_requests_total counter");
    expect(text).toContain("# TYPE http_request_duration_seconds histogram");
    expect(text).toContain("# TYPE process_cpu_seconds_total counter");
    expect(text).toContain("# TYPE nodejs_eventloop_lag_seconds gauge");
  });

  it("says which version runs before the first request", async () => {
    const samples = parseSamples(await application().metrics.registry.metrics());
    expect(samples.filter(({ name }) => name === "service_info")).toEqual([{ name: "service_info", labels: { version: "c0ffee" }, value: 1 }]);
  });

  it("belongs to one createMetrics call: a second one starts from nothing", async () => {
    const first = application();
    const second = application();
    await first.app.inject({ method: "GET", url: "/open" });

    expect(await requestsCounted(first.metrics.registry)).toBe(1);
    expect(await requestsCounted(second.metrics.registry)).toBe(0);
  });
});

describe("the gauges of the database pool", () => {
  const pooled = (pool: NonNullable<MetricsOptions["pool"]>) => createMetrics({ tenantOf: tenantOfRequest, version: "c0ffee", pool }).registry;
  const poolSamples = async (registry: Metrics["registry"]) => parseSamples(await registry.metrics()).filter((sample) => sample.name.startsWith("db_pool_"));

  it("show the pool's counts as they are at the scrape, not as they were at the start", async () => {
    const pool = { totalCount: 0, idleCount: 0, waitingCount: 0 };
    const registry = pooled(pool);
    expect((await poolSamples(registry)).map((sample) => sample.value)).toEqual([0, 0, 0]);

    Object.assign(pool, { totalCount: 5, idleCount: 2, waitingCount: 3 });

    expect(await poolSamples(registry)).toEqual([
      { name: "db_pool_connections", labels: { state: "total" }, value: 5 },
      { name: "db_pool_connections", labels: { state: "idle" }, value: 2 },
      { name: "db_pool_waiting_clients", labels: {}, value: 3 },
    ]);

    Object.assign(pool, { totalCount: 5, idleCount: 5, waitingCount: 0 });

    expect((await poolSamples(registry)).map((sample) => sample.value)).toEqual([5, 5, 0]);
  });

  it("are two gauges beside the request metrics", async () => {
    const text = await pooled({ totalCount: 1, idleCount: 1, waitingCount: 0 }).metrics();

    expect(text).toContain("# TYPE db_pool_connections gauge");
    expect(text).toContain("# TYPE db_pool_waiting_clients gauge");
    expect(text).toContain("# TYPE http_requests_total counter");
  });

  it("are left out by a service without a pool", async () => {
    expect(await application().metrics.registry.metrics()).not.toContain("db_pool");
  });
});

describe("the metrics listener", () => {
  const listeners: MetricsServer[] = [];
  afterEach(async () => {
    await Promise.all(listeners.splice(0).map((listener) => listener.close().catch(() => undefined)));
  });

  /** A listener on a free port of the loopback interface, and the URL of a path on it. */
  async function listen(metrics: Metrics): Promise<{ listener: MetricsServer; at: (path: string) => string }> {
    const listener = await startMetricsServer(metrics.registry, { port: 0, host: "127.0.0.1" });
    listeners.push(listener);
    return { listener, at: (path) => `http://127.0.0.1:${listener.port}${path}` };
  }

  it("answers GET /metrics in the Prometheus text format with what was recorded", async () => {
    const { metrics, app } = application();
    await app.inject({ method: "GET", url: "/v1/things/5", headers: await bearer({ organization: ["acme"] }) });
    const { at } = await listen(metrics);

    const response = await fetch(at("/metrics"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const body = await response.text();
    expect(body).toContain("# HELP http_requests_total ");
    expect(body).toContain('http_requests_total{method="GET",route="/v1/things/:id",status_code="200",tenant="acme"} 1');
    expect(body).toContain('http_request_duration_seconds_count{method="GET",route="/v1/things/:id",status_code="200"} 1');
    expect(body).toContain("process_cpu_seconds_total");
  });

  it("does not count its own scrapes as requests", async () => {
    const { metrics } = application();
    const { at } = await listen(metrics);
    await (await fetch(at("/metrics"))).text();

    expect(await requestsCounted(metrics.registry)).toBe(0);
  });

  it("takes a query string after the path", async () => {
    const { at } = await listen(application().metrics);

    const response = await fetch(at("/metrics?name[]=http_requests_total"));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("# TYPE http_requests_total counter");
  });

  it.each(["/", "/metrics/", "/Metrics", "/metrics/extra", "/metricsx", "/health/live", "/v1/me", "//metrics"])("answers 404 without any metrics on %s", async (path) => {
    const { at } = await listen(application().metrics);

    const response = await fetch(at(path));

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not found\n");
  });

  it.each(["POST", "PUT", "DELETE", "HEAD"])("answers 405 with Allow: GET to %s /metrics", async (method) => {
    const { at } = await listen(application().metrics);

    const response = await fetch(at("/metrics"), { method });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
    expect(await response.text()).not.toContain("# TYPE");
  });

  it("answers 500 and keeps the reason to itself when the metrics cannot be collected", async () => {
    const { metrics } = application();
    vi.spyOn(metrics.registry, "metrics").mockRejectedValue(new Error("a collector blew up at line 12"));
    const { at } = await listen(metrics);

    const response = await fetch(at("/metrics"));

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("The metrics could not be collected\n");
  });

  it("reports the port it got, and fails to start on a port that is taken", async () => {
    const { metrics } = application();
    const { listener } = await listen(metrics);

    expect(listener.port).toBeGreaterThan(0);
    await expect(startMetricsServer(metrics.registry, { port: listener.port, host: "127.0.0.1" })).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("listens on every interface unless it is given a host", async () => {
    const listener = await startMetricsServer(application().metrics.registry, { port: 0 });
    listeners.push(listener);

    expect((await fetch(`http://127.0.0.1:${listener.port}/metrics`)).status).toBe(200);
  });

  it("closes at once though a scraper still holds its idle connection, and answers no more", async () => {
    const { listener, at } = await listen(application().metrics);
    await (await fetch(at("/metrics"), { headers: { connection: "keep-alive" } })).text();
    const started = Date.now();

    await listener.close();

    expect(Date.now() - started).toBeLessThan(500);
    await expect(fetch(at("/metrics"))).rejects.toThrow();
  });

  it("gives a scrape that is being answered a second, then cuts it and closes", async () => {
    const { metrics } = application();
    let collecting = (): void => undefined;
    const asked = new Promise<void>((resolve) => (collecting = resolve));
    vi.spyOn(metrics.registry, "metrics").mockImplementation(() => {
      collecting();
      return new Promise<string>(() => undefined);
    });
    const { listener, at } = await listen(metrics);
    const scrape = fetch(at("/metrics")).then(
      () => "answered",
      () => "cut",
    );
    await asked;
    const started = Date.now();

    await listener.close();

    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(950);
    expect(waited).toBeLessThan(3000);
    await expect(scrape).resolves.toBe("cut");
  });
});
