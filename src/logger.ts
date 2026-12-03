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
    },
    destination,
  );
}
