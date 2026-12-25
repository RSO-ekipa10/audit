import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import { traceMixin } from "./adapters/tracing/log.js";

/**
 * JSON logs; every line names the service and its version, and one written inside a trace the trace (trace_id, span_id).
 * The Authorization header and cookies are redacted wherever a log line could carry them; the web layer binds the
 * request, correlation, tenant and user ids.
 */
export function createLogger(level: string, version: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "audit", version },
      timestamp: pino.stdTimeFunctions.isoTime,
      mixin: traceMixin,
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", "headers.authorization", "authorization", "*.authorization"],
        censor: "[redacted]",
      },
      serializers: {
        // The pool hangs the whole client on the error of an idle connection: pages of internals and its cancel key.
        // Node hangs the bytes of a request it cannot parse on that error, the token among them; Fastify logs it at `trace`.
        err: (error: unknown) => {
          const serialized = pino.stdSerializers.err(error as Error);
          if (error instanceof Error) {
            delete serialized["client"];
            delete serialized["rawPacket"];
          }
          return serialized;
        },
      },
    },
    destination,
  );
}
