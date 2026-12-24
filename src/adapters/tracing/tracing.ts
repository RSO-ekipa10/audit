// Traces with OpenTelemetry (ADR-072). This folder is the same in every service of the platform; what differs between
// them comes in through the options of startTracing.
//
//   - The trace context is W3C's `traceparent`. It comes in and goes on whether or not this service sends traces, so one
//     that does not leaves no hole between two that do.
//   - Spans are made here and by hand, on the OpenTelemetry API: the ready-made instrumentations record raw URLs, query
//     strings and error messages by themselves, and the one for pg needs a loader hook in an ES module.
//   - Attributes are the names of OpenTelemetry's semantic conventions, and tenant.id. None is ever a token, a cookie, an
//     invite code, an e-mail address, a value of a statement or a URL.
//   - Work outside a trace (the polls of the background loops, the probes) makes no spans.

import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import type { FastifyRequest } from "fastify";
import type { TracingLogger } from "./export.js";
import { traceFetch } from "./fetch.js";
import { traceRequests } from "./requests.js";
import type { RequestTracing } from "./requests.js";

export interface TracingOptions {
  /** service.name and service.version of every span. */
  service: string;
  version: string;
  /** OTEL_EXPORTER_OTLP_ENDPOINT: where the traces go, with OTLP over HTTP; null sends none. */
  endpoint: string | null;
  /** The tenant of the request's verified token, as for the metrics. */
  tenantOf: (request: FastifyRequest) => string | null | undefined;
  /** Whether a 5xx was meant, because somebody has switched off what the request asks for: its span has not failed then. */
  refusedOnPurpose?: (request: FastifyRequest) => boolean;
  logger: TracingLogger;
  /** How long a finished span waits for others to go with; 2 s when not given. */
  sendEveryMs?: number;
}

/** Made with `fastifyOptions`, the application is attached before any other hook, so that their work is in the trace too. */
export interface Tracing extends RequestTracing {
  /** Sends what is left, for 2 s at most, and ends the tracing. Never fails. */
  stop(): Promise<void>;
}

const STOP_WAIT_MS = 2000;

/** One at a time in a process: the API keeps the context, the propagator and the provider globally. */
export async function startTracing({ service, version, endpoint, tenantOf, refusedOnPurpose, logger, sendEveryMs = 2000 }: TracingOptions): Promise<Tracing> {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  // Without an address the SDK is not even loaded; the API alone then hands the caller's context on.
  const provider = endpoint === null ? null : (await import("./export.js")).createProvider({ service, version, endpoint, logger, sendEveryMs });
  if (provider !== null) trace.setGlobalTracerProvider(provider);
  const stopFetch = traceFetch();

  return {
    ...traceRequests(tenantOf, refusedOnPurpose),
    async stop() {
      stopFetch();
      let limit: NodeJS.Timeout | undefined;
      const waited = new Promise<void>((resolve) => {
        limit = setTimeout(resolve, STOP_WAIT_MS);
      });
      await Promise.race([provider?.shutdown().catch(() => undefined), waited]);
      clearTimeout(limit);
      trace.disable();
      propagation.disable();
      context.disable();
    },
  };
}
