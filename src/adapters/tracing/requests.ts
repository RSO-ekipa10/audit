import type { IncomingMessage } from "node:http";
import { ROOT_CONTEXT, SpanKind, context, propagation, trace } from "@opentelemetry/api";
import type { Context, Span } from "@opentelemetry/api";
import { LogController } from "fastify";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest, FastifyServerOptions } from "fastify";
import { idsBound, traceIds } from "./log.js";
import { markFailed, tracer } from "./span.js";

/** The probes, which come every few seconds and say nothing about a user's request. */
const UNTRACED = "/health/";

export interface RequestTracing {
  /** For the call that makes the application, `Fastify({ ...fastifyOptions })`: they start and end the spans. */
  fastifyOptions: Pick<FastifyServerOptions, "childLoggerFactory" | "logController">;
  /** Names the spans after their routes and makes them the active ones. */
  attach(app: FastifyInstance): void;
}

/**
 * A span for each request, named after its route's template, in the trace that the caller's `traceparent` names or in a
 * new one. It has the method, the route, the status and the tenant. The URL stays out: paths hold invite codes and user
 * ids, and a query string anything at all.
 *
 * Fastify answers some requests without running a hook: a URL that does not decode, a path parameter that is too long,
 * anything that arrives while it closes. It makes a logger for those too and tells its log controller about them, so the
 * spans start with the one and end with the other.
 */
export function traceRequests(
  tenantOf: (request: FastifyRequest) => string | null | undefined,
  refusedOnPurpose: (request: FastifyRequest) => boolean = () => false,
): RequestTracing {
  // By the raw request and by its logger, which is all that the refusal of a closing server hands on.
  const traced = new WeakMap<IncomingMessage | FastifyBaseLogger, { span: Span; own: Context }>();

  // Asked in an event listener, where an error would end the process.
  const about = <T>(request: FastifyRequest, ask: (request: FastifyRequest) => T): T | null => {
    try {
      return ask(request);
    } catch {
      return null;
    }
  };

  const answered = (span: Span, status: number, onPurpose = false): void => {
    span.setAttribute("http.response.status_code", status);
    // A 4xx is the caller's error, not the service's.
    if (status >= 500 && !onPurpose) markFailed(span, String(status));
  };

  const finish = (span: Span, request: FastifyRequest, reply: FastifyReply): void => {
    const tenantId = about(request, tenantOf);
    if (tenantId) span.setAttribute("tenant.id", tenantId);
    if (reply.raw.writableEnded) answered(span, reply.statusCode, about(request, refusedOnPurpose) === true);
    // The caller hung up before the answer was out.
    else markFailed(span, "aborted");
    span.end();
  };

  class SpanEnds extends LogController {
    override incomingRequest(request: FastifyRequest, reply: FastifyReply, metadata?: Record<string, unknown>): void {
      const span = traced.get(request.raw)?.span;
      // Not onResponse: that one never comes for a caller that hung up.
      if (span !== undefined) reply.raw.once("close", () => finish(span, request, reply));
      super.incomingRequest(request, reply, metadata);
    }

    override serviceUnavailable(logger: FastifyBaseLogger, server: FastifyInstance): void {
      const span = traced.get(logger)?.span;
      if (span !== undefined) {
        answered(span, 503);
        span.end();
      }
      super.serviceUnavailable(logger, server);
    }
  }

  return {
    fastifyOptions: {
      logController: new SpanEnds(),
      childLoggerFactory: (logger, bindings, options, raw) => {
        if (raw.url?.startsWith(UNTRACED)) return logger.child(bindings, options);
        const method = raw.method ?? "HTTP";
        const parent = propagation.extract(ROOT_CONTEXT, raw.headers);
        const span = tracer().startSpan(method, { kind: SpanKind.SERVER, attributes: { "http.request.method": method } }, parent);
        const started = { span, own: trace.setSpan(parent, span) };
        // Bound, for the lines written outside the request's context: "incoming request" before any hook, "request
        // completed" after the answer.
        const child = idsBound(logger.child({ ...bindings, ...traceIds(span) }, options));
        traced.set(raw, started).set(child, started);
        return child;
      },
    },
    attach: (app) => {
      app.addHook("onRequest", (request, _reply, done) => {
        const started = traced.get(request.raw);
        if (started === undefined) {
          done();
          return;
        }
        const route = request.routeOptions.url;
        if (route !== undefined) started.span.updateName(`${request.method} ${route}`).setAttribute("http.route", route);
        // Fastify keeps it for the hooks that follow and for the handler, also over a body that arrives later.
        context.with(started.own, done);
      });
    },
  };
}
