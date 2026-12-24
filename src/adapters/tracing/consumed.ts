import { ROOT_CONTEXT, SpanKind, propagation, trace } from "@opentelemetry/api";
import type { Context } from "@opentelemetry/api";
import { errorType, inSpan, markFailed } from "./span.js";

/** The context that a `traceparent` from elsewhere names; null without one, and for text that is none. */
export function contextOf(traceparent: string | null): Context | null {
  if (traceparent === null) return null;
  const parent = propagation.extract(ROOT_CONTEXT, { traceparent });
  return trace.getSpanContext(parent) === undefined ? null : parent;
}

export interface ConsumedMessage {
  /** The NATS subject. */
  subject: string;
  /** The message's header of that name; null without one. */
  traceparent: string | null;
}

/** What turns out about the message while it is handled. */
export interface Handling {
  /** The event that is in it. */
  event(event: { id: string; type: string }): void;
  /** Why it is given back or dropped, where that is no error of `work` itself. */
  failed(error: unknown): void;
}

const UNTRACED: Handling = { event: () => undefined, failed: () => undefined };

/**
 * Handles one delivery of a message in the trace of the request that led to it. The span hangs on the publisher's, so the
 * time between the two is the time the message waited; a message that comes again gets another one. It is "process" and
 * the event's type, or "process" alone for a message in which there is no event. Without a trace there is no span.
 */
export function processInTrace<T>({ subject, traceparent }: ConsumedMessage, work: (handling: Handling) => Promise<T>): Promise<T> {
  const parent = contextOf(traceparent);
  if (parent === null) return work(UNTRACED);
  const attributes = {
    "messaging.system": "nats",
    "messaging.operation.name": "process",
    "messaging.operation.type": "process",
    "messaging.destination.name": subject,
  };
  const traced = () => {
    const span = trace.getActiveSpan();
    return work({
      event: ({ id, type }) => void span?.updateName(`process ${type}`).setAttribute("messaging.message.id", id),
      failed: (error) => {
        if (span !== undefined) markFailed(span, errorType(error));
      },
    });
  };
  return inSpan("process", { kind: SpanKind.CONSUMER, attributes }, traced, parent);
}
