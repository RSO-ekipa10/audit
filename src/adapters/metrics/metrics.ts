// Request metrics of a service: rate, errors and duration of its HTTP API. This file is the same in every service of
// the platform; what differs between them comes in through the options of createMetrics.
//
// What each service exposes, so that one dashboard and one set of alerts read them all:
//   - prom-client 15 on a registry of the service's own, with prom-client's default process metrics.
//   - http_requests_total (counter) with the labels method, route, status_code and tenant.
//   - http_request_duration_seconds (histogram, prom-client's default buckets) with method, route and status_code. It
//     has no tenant: a histogram is 14 series for each combination of labels, and anybody can create a tenant.
//   - route is the template of the matched route ("/v1/items/:id"), or "unmatched" when no route matched. A raw URL or
//     an id as a label value would grow the number of series without bound.
//   - Fastify answers a URL it cannot route (400 for a broken encoding, 414 for too long a parameter) without running
//     any hook. The service's frameworkErrors handler reports those through recordFrameworkError, as "unmatched".
//   - A client that hangs up before its answer is complete gets no status, so its request has the status_code 499 and
//     the time until then. Without them the slowest requests, those a caller gave up on, would be missing.
//   - tenant is the tenant of the token that the service itself verified, or "none". It is never read from a header
//     or the body, which any caller can write.
//   - A service with a database also reports its connection pool, read at every scrape: db_pool_connections (gauge,
//     state "total" or "idle") and db_pool_waiting_clients (gauge).
//   - service_info (gauge, always 1) says which version runs in its label version, so that a change in any other series
//     can be set against a release.
//   - GET /metrics has a listener of its own on METRICS_PORT (9464 by default). The API port never serves it, so the
//     gateway has nothing to route there. The listener closes with the service.
//   - The chart names the container port "metrics", writes the Pod annotations prometheus.io/scrape, /port and /path,
//     and has a NetworkPolicy rule that lets the monitoring namespace reach that port.

import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

declare module "fastify" {
  interface FastifyInstance {
    /** Counts an answer of the frameworkErrors handler; call it once the answer is sent. Set by Metrics.attach. */
    recordFrameworkError?: (request: FastifyRequest, reply: FastifyReply) => void;
  }
}

export const METRICS_PATH = "/metrics";
/** The route label of a request that no route matched. */
export const UNMATCHED_ROUTE = "unmatched";
/** The tenant label of a request without a verified tenant. */
export const NO_TENANT = "none";
/** The status label of a request whose connection closed before its answer was complete; nginx's number for it. */
export const CLIENT_CLOSED_REQUEST = 499;

export interface MetricsOptions {
  /**
   * The tenant of the request's verified token; null or undefined when the request has no verified token or its token
   * names no tenant. It may read only what the service's own token check left on the request.
   */
  tenantOf: (request: FastifyRequest) => string | null | undefined;
  /** The running version of the service (SERVICE_VERSION). */
  version: string;
  /** The service's database pool (a pg.Pool has these counts); a service without a database leaves it out. */
  pool?: { readonly totalCount: number; readonly idleCount: number; readonly waitingCount: number };
}

export interface Metrics {
  registry: Registry;
  /**
   * Adds the hooks that record every request, answered or given up by its client, and recordFrameworkError for the
   * answers no hook sees. Fastify takes no hook once the application is ready.
   */
  attach(app: FastifyInstance): void;
}

export interface MetricsServerOptions {
  port: number;
  /** "0.0.0.0" when not given: Prometheus scrapes the Pod's own address. */
  host?: string;
}

export interface MetricsServer {
  /** The port the listener got; the real one when it was started with 0. */
  port: number;
  /** Resolves once the listener is closed. */
  close(): Promise<void>;
}

const DURATION_LABELS = ["method", "route", "status_code"] as const;
const REQUEST_LABELS = [...DURATION_LABELS, "tenant"] as const;

// A scrape still being answered when the listener closes gets this long; after it the connection is cut.
const CLOSE_GRACE_MS = 1000;

/**
 * A registry with the process metrics, the two request metrics, the version and, given a pool, its two gauges; and the
 * hooks that record the requests.
 */
export function createMetrics(options: MetricsOptions): Metrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const requests = new Counter({
    name: "http_requests_total",
    help: "HTTP requests by method, route template, status code (499: the client hung up) and tenant.",
    labelNames: REQUEST_LABELS,
    registers: [registry],
  });
  const durations = new Histogram({
    name: "http_request_duration_seconds",
    help: "Seconds from the arrival of an HTTP request to the end of its answer, or until its client hung up.",
    labelNames: DURATION_LABELS,
    registers: [registry],
  });

  new Gauge({
    name: "service_info",
    help: "Always 1; the label is the running version of the service.",
    labelNames: ["version"],
    registers: [registry],
  }).set({ version: options.version }, 1);

  // Read when Prometheus asks, not on a timer: the counts are the pool's own and always current.
  const { pool } = options;
  if (pool !== undefined) {
    new Gauge({
      name: "db_pool_connections",
      help: "Connections of the database pool: all it holds (total) and those not in use (idle).",
      labelNames: ["state"],
      registers: [registry],
      collect() {
        this.set({ state: "total" }, pool.totalCount);
        this.set({ state: "idle" }, pool.idleCount);
      },
    });
    new Gauge({
      name: "db_pool_waiting_clients",
      help: "Callers waiting for a connection of the database pool; above 0 the pool is the bottleneck.",
      registers: [registry],
      collect() {
        this.set(pool.waitingCount);
      },
    });
  }

  // A tenantOf that throws must not cost the request its count.
  const tenantLabel = (request: FastifyRequest): string => {
    try {
      const tenant = options.tenantOf(request);
      return typeof tenant === "string" && tenant !== "" ? tenant : NO_TENANT;
    } catch {
      return NO_TENANT;
    }
  };

  // Only a request that the not-found handler answered has no template; a 404 sent by a matched route keeps its own.
  const routeLabel = (request: FastifyRequest): string => request.routeOptions.url ?? UNMATCHED_ROUTE;

  const record = (request: FastifyRequest, reply: FastifyReply, status: number, route: string, tenant: string): void => {
    const labels = { method: request.method, route, status_code: String(status) };
    requests.inc({ ...labels, tenant });
    // elapsedTime is in milliseconds, counted from the moment Fastify got the request; 0 for a framework error, whose
    // time Fastify does not take.
    durations.observe(labels, reply.elapsedTime / 1000);
  };

  // An answer that went out comes to its end twice, as onResponse and as "close".
  const recorded = new WeakSet<FastifyRequest>();
  const recordOnce = (request: FastifyRequest, reply: FastifyReply): void => {
    if (recorded.has(request)) return;
    recorded.add(request);
    // Until a handler answers, reply.statusCode is a 200 that nobody was sent.
    const status = reply.raw.writableEnded ? reply.statusCode : CLIENT_CLOSED_REQUEST;
    record(request, reply, status, routeLabel(request), tenantLabel(request));
  };

  return {
    registry,
    attach: (app) => {
      app.addHook("onRequest", (request, reply, done) => {
        // Not onRequestAbort: it never comes once the body has been read, which leaves out nearly every POST.
        reply.raw.once("close", () => recordOnce(request, reply));
        done();
      });
      // Not "close" alone: a hook that refuses a request before the one above leaves it without the listener.
      app.addHook("onResponse", (request, reply, done) => {
        recordOnce(request, reply);
        done();
      });
      // No route matched and no token was checked before these answers.
      app.decorate("recordFrameworkError", (request: FastifyRequest, reply: FastifyReply) => record(request, reply, reply.statusCode, UNMATCHED_ROUTE, NO_TENANT));
    },
  };
}

const PLAIN_TEXT = { "content-type": "text/plain; charset=utf-8" };

async function answer(registry: Registry, request: IncomingMessage, response: ServerResponse): Promise<void> {
  // A scraper may add a query string; only the path decides.
  const path = (request.url ?? "").split("?", 1)[0];
  if (path !== METRICS_PATH) {
    response.writeHead(404, PLAIN_TEXT).end("Not found\n");
    return;
  }
  if (request.method !== "GET") {
    response.writeHead(405, { ...PLAIN_TEXT, allow: "GET" }).end("Method not allowed\n");
    return;
  }
  let body: string;
  try {
    body = await registry.metrics();
  } catch {
    // The reason is nobody's business on this port.
    response.writeHead(500, PLAIN_TEXT).end("The metrics could not be collected\n");
    return;
  }
  response.writeHead(200, { "content-type": registry.contentType }).end(body);
}

/** Starts the listener of GET /metrics; every other path there answers 404. Rejects when the port cannot be bound. */
export function startMetricsServer(registry: Registry, options: MetricsServerOptions): Promise<MetricsServer> {
  const server = createServer((request, response) => void answer(registry, request, response));

  const close = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const cut = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
      cut.unref();
      // close() also drops the idle connection a scraper keeps between scrapes.
      server.close((error) => {
        clearTimeout(cut);
        if (error) reject(error);
        else resolve();
      });
    });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port: options.port, host: options.host ?? "0.0.0.0" }, () => {
      server.off("error", reject);
      resolve({ port: (server.address() as AddressInfo).port, close });
    });
  });
}
