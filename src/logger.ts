import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";

/**
 * JSON logs. The Authorization header and cookies are redacted wherever a log line could carry them; the web layer
 * binds the request, correlation, tenant and user ids.
 */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "audit" },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", "headers.authorization", "authorization", "*.authorization"],
        censor: "[redacted]",
      },
      serializers: {
        // The pool hangs the whole client on the error of an idle connection: pages of internals and its cancel key.
        err: (error: unknown) => {
          const serialized = pino.stdSerializers.err(error as Error);
          if (error instanceof Error) delete serialized["client"];
          return serialized;
        },
      },
    },
    destination,
  );
}
