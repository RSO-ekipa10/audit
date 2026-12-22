import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NEVER_REFUSED, registerLoadShedding } from "../../src/web/load-shedding.js";
import type { LoadLimits } from "../../src/web/load-shedding.js";
import { registerProblemHandlers } from "../../src/web/problems.js";

const TENANT_BUSY = { type: "urn:chance:problem:tenant-busy", title: "Too Many Requests", status: 429, code: "tenant_busy" };
const OVERLOADED = { type: "urn:chance:problem:overloaded", title: "Service Unavailable", status: 503, code: "overloaded" };

describe("load shedding", () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  /** GET /work waits for finish(); GET /probe is a probe. */
  function service(limits?: LoadLimits) {
    const waiting: (() => void)[] = [];
    app = Fastify({ logger: false });
    registerProblemHandlers(app);
    // Stands in for the token check, which leaves the tenant on the request before the places are given out.
    registerLoadShedding(app, limits, (request) => (request.headers["x-tenant"] as string | undefined) ?? null);
    app.get("/work", () => new Promise((resolve) => waiting.push(() => resolve({ done: true }))));
    app.get("/probe", NEVER_REFUSED, () => ({ ok: true }));
    return { waiting, finish: () => waiting.splice(0).forEach((end) => end()) };
  }

  const get = async (url: string, tenant?: string) => {
    const response = await app.inject({ method: "GET", url, headers: tenant === undefined ? {} : { "x-tenant": tenant } });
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

  it("gives one tenant only its share: its next request is refused with 429, everybody else is served", async () => {
    const { waiting, finish } = service({ maxInFlight: 10, maxInFlightPerTenant: 2 });
    const running = [get("/work", "acme"), get("/work", "ACME")];
    await vi.waitFor(() => expect(waiting).toHaveLength(2));

    await expect(get("/work", "acme")).resolves.toMatchObject({ status: 429, retryAfter: "2", body: TENANT_BUSY });
    const others = [get("/work", "globex"), get("/work"), get("/work"), get("/work")];
    await vi.waitFor(() => expect(waiting).toHaveLength(6));
    await expect(get("/probe", "acme")).resolves.toMatchObject({ status: 200 });

    finish();
    expect((await Promise.all([...running, ...others])).map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 200]);
  });

  it("gives a tenant its places back one by one, as its requests end", async () => {
    const { waiting } = service({ maxInFlight: 10, maxInFlightPerTenant: 2 });
    const first = get("/work", "acme");
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    const second = get("/work", "acme");
    await vi.waitFor(() => expect(waiting).toHaveLength(2));

    waiting.shift()?.();
    await first;
    const third = get("/work", "acme");
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    await expect(get("/work", "acme")).resolves.toMatchObject({ status: 429 });

    waiting.splice(0).forEach((end) => end());
    await expect(Promise.all([second, third])).resolves.toMatchObject([{ status: 200 }, { status: 200 }]);
  });

  it("leaves half of the places to the others unless told otherwise", async () => {
    const { waiting, finish } = service({ maxInFlight: 3 });
    const running = [get("/work", "acme"), get("/work", "acme")];
    await vi.waitFor(() => expect(waiting).toHaveLength(2));

    await expect(get("/work", "acme")).resolves.toMatchObject({ status: 429 });
    const other = get("/work", "globex");
    await vi.waitFor(() => expect(waiting).toHaveLength(3));
    // Now nobody has a place left: that is the service's 503, not the tenant's 429.
    await expect(get("/work", "acme")).resolves.toMatchObject({ status: 503 });
    finish();
    await Promise.all([...running, other]);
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

  it("gives no place to a request whose body never comes, whether it stays or hangs up", async () => {
    const { waiting, finish } = service({ maxInFlight: 1 });
    app.post("/body", () => ({ ok: true }));
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const half = "content-type: application/json\r\ncontent-length: 10\r\n\r\n{";
    const sockets = ["POST /body", "POST /missing", "POST /work"].map((line) => connect(port, "127.0.0.1").on("error", () => undefined).setNoDelay(true).once("connect", function (this: Socket) {
      this.write(`${line} HTTP/1.1\r\nhost: test\r\n${half}`);
    }));
    const connections = () => new Promise<number>((resolve) => app.server.getConnections((_error, count) => resolve(count)));
    await vi.waitFor(async () => expect(await connections()).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 50));

    const served = async (meanwhile: () => Promise<void> = () => Promise.resolve()) => {
      const answer = get("/work");
      await vi.waitFor(() => expect(waiting).toHaveLength(1));
      await meanwhile();
      finish();
      expect((await answer).status).toBe(200);
    };
    await served(async () => {
      // At the door, without waiting for the body.
      const refused = connect(port, "127.0.0.1").on("error", () => undefined);
      refused.write(`POST /body HTTP/1.1\r\nhost: test\r\n${half}`);
      const [answer] = (await once(refused, "data")) as [Buffer];
      expect(answer.toString()).toMatch(/^HTTP\/1\.1 503 /);
      refused.destroy();
    });
    sockets.forEach((socket) => socket.destroy());
    await vi.waitFor(async () => expect(await connections()).toBe(0));
    await served();
  });

  it("gives no place to a client that hung up before its request got that far", async () => {
    const { waiting, finish } = service({ maxInFlight: 1 });
    let arrived = false;
    let gone = false;
    let goOn: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (goOn = resolve));
    app.addHook("preParsing", async (_request, reply) => {
      if (arrived) return;
      arrived = true;
      reply.raw.once("close", () => (gone = true));
      await held;
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const client = httpRequest({ host: "127.0.0.1", port, path: "/work" }).on("error", () => undefined);
    client.end();
    await vi.waitFor(() => expect(arrived).toBe(true));
    client.destroy();
    await vi.waitFor(() => expect(gone).toBe(true));
    goOn();
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    finish();

    const next = get("/work");
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    finish();
    expect((await next).status).toBe(200);
  });

  it("asks again once the body is there: of those the door let in together, only as many as there are places go on", async () => {
    const { waiting, finish } = service({ maxInFlight: 1 });
    let arrived = 0;
    let bodies: () => void = () => undefined;
    const allAtOnce = new Promise<void>((resolve) => (bodies = resolve));
    app.addHook("preParsing", async () => {
      arrived += 1;
      await allAtOnce;
    });
    const answers = [get("/work"), get("/work"), get("/work")];
    await vi.waitFor(() => expect(arrived).toBe(3));

    bodies();
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));
    finish();
    expect((await Promise.all(answers)).map(({ status }) => status).sort()).toEqual([200, 503, 503]);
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
