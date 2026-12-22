import underPressure from "@fastify/under-pressure";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError } from "./problems.js";

export interface LoadLimits {
  /** Requests in progress at the same time; one more is refused. Default 100. */
  maxInFlight?: number;
  /** The mean event-loop delay of the last second above which every request is refused. Default 500. */
  maxEventLoopDelayMs?: number;
}

declare module "fastify" {
  interface FastifyContextConfig {
    /** Read by @fastify/under-pressure, whose types leave it out: what this route does instead of refusing. */
    pressureHandler?: () => unknown;
  }
}

const RETRY_AFTER_SECONDS = "2";

const overloaded = (): HttpError =>
  new HttpError(503, "overloaded", "The service has too many requests in progress; try again shortly", { "retry-after": RETRY_AFTER_SECONDS });

const serveAnyway = (): undefined => undefined;

/** Route options of the probes: a busy service that failed its liveness probe would be restarted for being busy. */
export const NEVER_REFUSED = { config: { pressureHandler: serveAnyway } } as const;

const isExempt = (request: FastifyRequest): boolean => request.routeOptions.config.pressureHandler === serveAnyway;

/**
 * Refuses requests at the door while the service has more than it can finish in time, before any of them costs a token
 * check or a database connection: a fast 503 for a few instead of a timeout for everyone.
 *
 * A request takes its place only once it has arrived whole. A place taken at the door would be free to hold: a hundred
 * clients that announce a body and never send it would shut everybody else out, some without a token.
 */
export function registerLoadShedding(app: FastifyInstance, { maxInFlight = 100, maxEventLoopDelayMs = 500 }: LoadLimits = {}): void {
  let inFlight = 0;
  app.addHook("onRequest", (request, _reply, done) => done(inFlight >= maxInFlight && !isExempt(request) ? overloaded() : undefined));
  // After the body was read. The door let in whoever came while there was a place, so it is asked again.
  app.addHook("preValidation", (request, reply, done) => {
    // Hung up already: its "close" has been and gone, and would never give the place back.
    if (isExempt(request) || reply.raw.destroyed) {
      done();
      return;
    }
    if (inFlight >= maxInFlight) {
      done(overloaded());
      return;
    }
    inFlight += 1;
    // Not onResponse: that one never comes for a client that hung up.
    reply.raw.once("close", () => {
      inFlight -= 1;
    });
    done();
  });
  void app.register(underPressure, { maxEventLoopDelay: maxEventLoopDelayMs, pressureHandler: () => Promise.reject(overloaded()) });
}
