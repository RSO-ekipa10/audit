import type { FastifyInstance } from "fastify";
import { NEVER_REFUSED } from "../load-shedding.js";
import { HttpError } from "../problems.js";
import { schemas } from "../schemas.js";

export interface HealthChecks {
  /** Resolves when the service's own database answers; rejects otherwise. */
  ping(): Promise<void>;
  /** True from the moment the process got SIGTERM: readiness then answers 503 while requests in flight finish. */
  isDraining(): boolean;
  /** The event consumers that the broker has refused since the start (see NatsEventConsumer). */
  refusedConsumers(): string[];
}

/** Kubernetes probes. No token needed; the gateway does not route them. */
export function registerHealthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  // Probes come every few seconds: log only their problems.
  const options = { ...NEVER_REFUSED, schema: schemas.health, logLevel: "warn" } as const;

  // Up as soon as the service listens; migrations ran before the server started.
  app.get("/health/startup", options, () => ({ status: "up" }));

  // Ready = the own database answers: an outage of a dependency must not take this pod out. A broker that is away is one,
  // a broker that refuses this version's consumers is not: such a version answers as if all were well and records nothing,
  // so it never gets ready and the one before goes on. Not ready either once shutting down, so the load balancer stops
  // sending new requests before the server closes.
  app.get("/health/ready", options, async (request) => {
    if (checks.isDraining()) throw new HttpError(503, "shutting_down", "The service is shutting down");
    const refused = checks.refusedConsumers();
    if (refused.length > 0) throw new HttpError(503, "not_ready", `The broker refuses the consumers ${refused.join(", ")}`);
    try {
      await checks.ping();
    } catch (error) {
      request.log.warn({ err: error }, "The database does not answer");
      throw new HttpError(503, "not_ready", "The database does not answer");
    }
    return { status: "up" };
  });

  // Live = the process runs and the event loop answers. Never touches the database: a database outage must not
  // restart the pod.
  app.get("/health/live", options, () => ({ status: "up" }));
}
