import { readFileSync } from "node:fs";
import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { tenantOfRequest } from "../../src/web/auth.js";

// src/main.ts opens ports and ends the process, so no test starts it. What only it decides about the metrics is read
// from its text: where the tenant label comes from, whose pool is reported, the listener's port and its closing.

const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8").replace(/\s+/g, " ");

const request = (parts: Record<string, unknown>): FastifyRequest => parts as unknown as FastifyRequest;

describe("tenantOfRequest", () => {
  it("is the tenant of the token that passed the check", () => {
    expect(tenantOfRequest(request({ auth: { userId: "admin-1", roles: ["tenant-admin"], tenantId: "acme" } }))).toBe("acme");
  });

  it("is null for a token without an organization, and for a request no token check has passed", () => {
    expect(tenantOfRequest(request({ auth: { userId: "admin-1", roles: ["platform-admin"], tenantId: null } }))).toBeNull();
    expect(tenantOfRequest(request({ auth: null }))).toBeNull();
  });

  it("reads nothing a caller can write: headers, query, path parameters, body", () => {
    const claimed = { "x-tenant-id": "acme", tenant: "acme", tenantId: "acme", tenantid: "acme" };
    expect(tenantOfRequest(request({ auth: null, headers: claimed, query: claimed, params: claimed, body: claimed }))).toBeNull();
  });
});

describe("src/main.ts", () => {
  it("labels the tenant with tenantOfRequest and hands the metrics to the application", () => {
    expect(main).toContain("const metrics = createMetrics({ tenantOf: tenantOfRequest, pool: pool ?? undefined });");
    expect(main).toMatch(/buildApp\(\{ logger, metrics, /);
  });

  it("reports the pool the store works on", () => {
    expect(main).toMatch(/pool = createPool\(config\.databaseUrl, config\.databasePoolMax, config\.databaseStatementTimeoutMs\);.*store = new PostgresStore\(pool, logger\);/);
  });

  it("serves the metrics on METRICS_PORT, before the API starts to listen", () => {
    const listener = main.indexOf("startMetricsServer(metrics.registry, { port: config.metricsPort })");
    expect(listener).toBeGreaterThan(-1);
    expect(listener).toBeLessThan(main.indexOf("app.listen("));
  });

  it("starts the inbox purge with the streams' age, and ends it before the pool it works on", () => {
    expect(main).toContain("new InboxPurge({ ...deps, keepMs: inboxKeepMs(config.streamMaxAgeDays) })");
    expect(main).toContain("inboxPurge.start();");
    expect(main).toMatch(/stopConsumers: async \(\) => \{ await consumer\?\.stop\(\); await inboxPurge\.stop\(\); \}, closeDatabase:/);
  });

  it("closes the listener in the shutdown, once the API server is closed", () => {
    expect(main).toContain("closeServer: async () => { await app.close(); await metricsServer.close(); },");
  });
});
