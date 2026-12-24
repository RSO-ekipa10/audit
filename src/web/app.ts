import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyInstance, FastifyServerOptions } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { v7 as uuidv7 } from "uuid";
import type { UseCases } from "../usecases/application.js";
import { authenticate, tenantOfRequest } from "./auth.js";
import type { AuthOptions } from "./auth.js";
import { registerLoadShedding } from "./load-shedding.js";
import type { LoadLimits } from "./load-shedding.js";
import { frameworkErrorHandler, registerProblemHandlers } from "./problems.js";
import { registerAuditRoutes } from "./routes/audit.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";

export interface WebDeps {
  logger: PinoLogger;
  auth: AuthOptions;
  health: HealthChecks;
  useCases: UseCases;
  /** Records the request metrics; left out, the application records none (most tests). */
  metrics?: { attach(app: FastifyInstance): void };
  /** Traces the requests; optional like the metrics. */
  tracing?: { fastifyOptions: Pick<FastifyServerOptions, "childLoggerFactory" | "logController">; attach(app: FastifyInstance): void };
  /** Whether an error of a use case is the store out of reach or too busy: a 503 then, not a 500. */
  isUnavailable?: (error: unknown) => boolean;
  /** When to refuse requests at the door. */
  load?: LoadLimits;
}

export interface RegisteredRoute {
  method: string;
  url: string;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every registered route, for the contract tests. */
    registeredRoutes: RegisteredRoute[];
  }
}

// Letters, digits and a few separators: a client cannot smuggle anything odd into logs and headers.
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Builds the Fastify application without starting it; the tests drive it with app.inject. */
export function buildApp(deps: WebDeps): FastifyInstance {
  const logger: FastifyBaseLogger = deps.logger;
  const app: FastifyInstance = Fastify({
    ...deps.tracing?.fastifyOptions,
    loggerInstance: logger,
    genReqId: () => uuidv7(),
    exposeHeadRoutes: false,
    bodyLimit: 16 * 1024,
    frameworkErrors: frameworkErrorHandler,
    // coerceTypes "array": a query parameter sent once still arrives as a list where the schema asks for one.
    ajv: { customOptions: { allErrors: true, removeAdditional: false, coerceTypes: "array" } },
  });

  const registeredRoutes: RegisteredRoute[] = [];
  app.decorate("registeredRoutes", registeredRoutes);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) registeredRoutes.push({ method, url: route.url });
  });

  app.decorateRequest("auth", null);
  app.decorateRequest("correlationId", "");

  // Before every other hook: what they do belongs to the trace too.
  deps.tracing?.attach(app);

  // Correlation: keep the caller's X-Correlation-Id or make one, send it back and bind it to the request logger.
  app.addHook("onRequest", (request, reply, done) => {
    const sent = request.headers["x-correlation-id"];
    request.correlationId = typeof sent === "string" && CORRELATION_ID.test(sent) ? sent : uuidv7();
    reply.header("x-correlation-id", request.correlationId);
    request.log = reply.log = request.log.child({ correlationId: request.correlationId });
    done();
  });

  // One hook for every answer, the 404 of a path no route matches included.
  deps.metrics?.attach(app);

  registerProblemHandlers(app, deps.isUnavailable);
  registerLoadShedding(app, deps.load, tenantOfRequest);
  // Only the audit routes check a token; the probes stay open.
  registerAuditRoutes(app, deps.useCases, authenticate(deps.auth));
  registerHealthRoutes(app, deps.health);

  return app;
}
