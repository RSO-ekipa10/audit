import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NEVER_REFUSED, registerLoadShedding } from "../../src/web/load-shedding.js";
import type { LoadLimits } from "../../src/web/load-shedding.js";
import { registerProblemHandlers } from "../../src/web/problems.js";

const OVERLOADED = { type: "urn:chance:problem:overloaded", title: "Service Unavailable", status: 503, code: "overloaded" };

describe("load shedding", () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  /** GET /work waits for finish(); GET /probe is a probe. */
  function service(limits?: LoadLimits) {
    const waiting: (() => void)[] = [];
    app = Fastify({ logger: false });
    registerProblemHandlers(app);
    registerLoadShedding(app, limits);
    app.get("/work", () => new Promise((resolve) => waiting.push(() => resolve({ done: true }))));
    app.get("/probe", NEVER_REFUSED, () => ({ ok: true }));
    return { waiting, finish: () => waiting.splice(0).forEach((end) => end()) };
  }

  const get = async (url: string) => {
    const response = await app.inject({ method: "GET", url });
    return { status: response.statusCode, retryAfter: response.headers["retry-after"], body: response.json<Record<string, unknown>>() };
  };

  it("refuses the request over the limit at once with Retry-After, and takes requests again when some have ended", async () => {
    const { waiting, finish } = service({ maxInFlight: 2 });
    const running = [get("/work"), get("/work")];
    await vi.waitFor(() => expect(waiting).toHaveLength(2));

    await expect(get("/work")).resolves.toMatchObject({ status: 503, retryAfter: "2", body: OVERLOADED });
    await expect(get("/missing")).resolves.toMatchObject({ status: 503 });

    finish();
    await expect(Promise.all(running)).resolves.toMatchObject([{ status: 200 }, { status: 200 }]);
    const next = get("/work");
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    finish();
    await expect(next).resolves.toMatchObject({ status: 200 });
  });

  it("still answers the probes, which take no place", async () => {
    const { waiting, finish } = service({ maxInFlight: 1 });
    await get("/probe");
    const running = get("/work");
    await vi.waitFor(() => expect(waiting).toHaveLength(1));

    await expect(get("/probe")).resolves.toMatchObject({ status: 200 });
    finish();
    await running;
  });

  it("gives the place of a client that hung up to the next one", async () => {
    const { waiting, finish } = service({ maxInFlight: 1 });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const client = httpRequest({ host: "127.0.0.1", port, path: "/work" }).on("error", () => undefined);
    client.end();
    await vi.waitFor(() => expect(waiting).toHaveLength(1));

    client.destroy();

    await vi.waitFor(async () => {
      const next = get("/work");
      await new Promise((resolve) => setImmediate(resolve));
      finish();
      expect((await next).status).toBe(200);
    });
  });

  it("refuses while the event loop lags, except the probes", async () => {
    service({ maxEventLoopDelayMs: 20 });
    await app.ready();
    // Two samples of the library, a second apart: the first may have begun before the lag.
    const until = Date.now() + 2300;
    while (Date.now() < until) {
      const blockedUntil = Date.now() + 100;
      while (Date.now() < blockedUntil);
      await new Promise((resolve) => setImmediate(resolve));
    }

    await expect(get("/work")).resolves.toMatchObject({ status: 503, retryAfter: "2", body: OVERLOADED });
    await expect(get("/probe")).resolves.toMatchObject({ status: 200 });
  });
});
