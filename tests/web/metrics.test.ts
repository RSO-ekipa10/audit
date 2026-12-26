import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_TENANT, UNMATCHED_ROUTE, createMetrics } from "../../src/adapters/metrics/metrics.js";
import type { Metrics } from "../../src/adapters/metrics/metrics.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { TENANT_A, TENANT_B, createHarness, tenantCreated } from "../support/harness.js";
import { requestsCounted } from "../support/metrics.js";

// The request metrics of the whole application: the two audit routes behind the token check, and the probes.

/** A well-formed tenant id nobody sent a TenantCreated for. */
const UNKNOWN_TENANT = "018f3c1e-7a00-7000-8000-0000000000cc";

let metrics: Metrics;
let h: Awaited<ReturnType<typeof createHarness>>;

beforeAll(async () => {
  metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
  h = await createHarness({ metrics });
  // Without their TenantCreated the audit routes answer 503.
  await h.record(tenantCreated(TENANT_A, 1));
  await h.record(tenantCreated(TENANT_B, 2));
});
afterAll(async () => {
  await h.app.close();
});

const adminOf = (tenant: string) => h.bearer({ sub: "admin-1", roles: ["tenant-admin"], organization: [tenant] });
const get = async (url: string, headers: Record<string, string> = {}) => (await h.app.inject({ method: "GET", url, headers })).statusCode;
const counted = (labels: Record<string, string>): Promise<number> => requestsCounted(metrics.registry, labels);

describe("the request metrics of audit", () => {
  it("counts a verification under its route and the tenant of the admin's token", async () => {
    expect(await get("/v1/audit/verify", await adminOf(TENANT_A))).toBe(200);

    expect(await counted({ method: "GET", route: "/v1/audit/verify", status_code: "200", tenant: TENANT_A })).toBe(1);
  });

  it("keeps the tenants apart on one route", async () => {
    expect(await get("/v1/audit", await adminOf(TENANT_A))).toBe(200);
    for (let i = 0; i < 2; i += 1) expect(await get("/v1/audit", await adminOf(TENANT_B))).toBe(200);

    expect(await counted({ route: "/v1/audit", status_code: "200", tenant: TENANT_A })).toBe(1);
    expect(await counted({ route: "/v1/audit", status_code: "200", tenant: TENANT_B })).toBe(2);
  });

  it("lets no filter of the query string into a label, whether the request passes or not", async () => {
    expect(await get("/v1/audit?actor=actor-of-the-query&correlationId=correlation-of-the-query", await adminOf(TENANT_A))).toBe(200);
    expect(await get("/v1/audit?limit=limit-of-the-query", await adminOf(TENANT_A))).toBe(400);

    expect(await counted({ route: "/v1/audit", status_code: "400", tenant: TENANT_A })).toBe(1);
    expect(await metrics.registry.metrics()).not.toContain("of-the-query");
  });

  it("counts a token without the role as a 403 of its tenant: the token itself passed the check", async () => {
    expect(await get("/v1/audit", await h.bearer({ roles: ["trader"], organization: [TENANT_A] }))).toBe(403);

    expect(await counted({ method: "GET", route: "/v1/audit", status_code: "403", tenant: TENANT_A })).toBe(1);
  });

  it("counts the 503 of a tenant that has no log yet under that tenant", async () => {
    expect(await get("/v1/audit/verify", await adminOf(UNKNOWN_TENANT))).toBe(503);

    expect(await counted({ method: "GET", route: "/v1/audit/verify", status_code: "503", tenant: UNKNOWN_TENANT })).toBe(1);
  });

  it("counts a request without a token, and one with a token of another key, as a 401 of no tenant", async () => {
    expect(await get("/v1/audit")).toBe(401);
    expect(await get("/v1/audit", { authorization: `Bearer ${await h.keys.signWithOtherKey({ roles: ["tenant-admin"], organization: [TENANT_A] })}` })).toBe(401);

    expect(await counted({ method: "GET", route: "/v1/audit", status_code: "401", tenant: NO_TENANT })).toBe(2);
  });

  it("counts the probes under their own routes, the 503 of a draining service too", async () => {
    expect(await get("/health/live")).toBe(200);
    h.setDraining(true);
    expect(await get("/health/ready")).toBe(503);
    h.setDraining(false);

    expect(await counted({ method: "GET", route: "/health/live", status_code: "200", tenant: NO_TENANT })).toBe(1);
    expect(await counted({ method: "GET", route: "/health/ready", status_code: "503", tenant: NO_TENANT })).toBe(1);
  });

  it("serves no /metrics on the API port: a problem 404 like any unknown path, counted as unmatched", async () => {
    const response = await h.app.inject({ method: "GET", url: "/metrics" });

    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.body).not.toContain("http_requests_total");
    expect(await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: "404", tenant: NO_TENANT })).toBe(1);
  });

  it("counts the 400 of a URL that does not decode, which Fastify gives before any check, as unmatched and of no tenant", async () => {
    expect(await get("/v1/audit/%zz", await adminOf(TENANT_A))).toBe(400);

    expect(await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: "400", tenant: NO_TENANT })).toBe(1);
    expect(await metrics.registry.metrics()).not.toContain("%zz");
  });

  it("answers the same when nothing records", async () => {
    const plain = await createHarness();

    expect((await plain.app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect((await plain.app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(404);
    await plain.app.close();
  });
});
