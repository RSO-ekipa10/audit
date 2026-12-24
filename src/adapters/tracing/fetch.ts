import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { SpanKind, context, propagation, trace } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/api";
import { errorType, inTrace, markFailed, tracer } from "./span.js";

/** The part of undici's request that its diagnostics channels hand out and this file uses. */
interface OutgoingRequest {
  origin: string | URL;
  method: string;
  addHeader(name: string, value: string): unknown;
}

interface Message {
  request: OutgoingRequest;
  response: { statusCode: number };
  error: unknown;
}

/**
 * Every fetch made inside a trace carries the trace on in its `traceparent` and, if the trace is kept, gets a span with
 * the method, the host and the status. The path and the query stay out: Keycloak's hold user ids and search terms.
 * Outside a trace nothing happens. Node's fetch announces its requests on undici's diagnostics channels, so there is
 * nothing to patch. An error thrown in here would end the process.
 *
 * Returns what stops it.
 */
export function traceFetch(): () => void {
  const calls = new WeakMap<OutgoingRequest, { span: Span; answered: boolean }>();

  const listeners: Record<string, (message: Message) => void> = {
    "undici:request:create": ({ request }) => {
      let carried = context.active();
      if (inTrace()) {
        const { hostname, port, protocol } = new URL(request.origin);
        const attributes = {
          "http.request.method": request.method,
          "server.address": hostname,
          "server.port": Number(port || (protocol === "https:" ? 443 : 80)),
        };
        const span = tracer().startSpan(`${request.method} ${hostname}`, { kind: SpanKind.CLIENT, attributes }, carried);
        calls.set(request, { span, answered: false });
        carried = trace.setSpan(carried, span);
      }
      propagation.inject(carried, request, { set: (to, name, value) => void to.addHeader(name, value) });
    },
    "undici:request:headers": ({ request, response: { statusCode } }) => {
      const call = calls.get(request);
      if (call === undefined) return;
      call.answered = true;
      call.span.setAttribute("http.response.status_code", statusCode);
      if (statusCode >= 400) markFailed(call.span, String(statusCode));
    },
    "undici:request:trailers": ({ request }) => calls.get(request)?.span.end(),
    "undici:request:error": ({ request, error }) => {
      const call = calls.get(request);
      if (call === undefined) return;
      // A body that nobody wants is cancelled, which is an abort too, but not a failure of the call.
      if (!(call.answered && errorType(error) === "AbortError")) markFailed(call.span, errorType(error));
      call.span.end();
    },
  };

  const subscriptions = Object.entries(listeners).map(([channel, listener]) => ({ channel, listener: (message: unknown) => listener(message as Message) }));
  for (const { channel, listener } of subscriptions) subscribe(channel, listener);
  return () => {
    for (const { channel, listener } of subscriptions) unsubscribe(channel, listener);
  };
}
