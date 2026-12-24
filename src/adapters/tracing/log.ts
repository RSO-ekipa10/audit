import { isSpanContextValid, trace } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/api";

/** The two fields that lead from a log line to its trace; none without one. */
export function traceIds(span: Span | undefined): { trace_id?: string; span_id?: string } {
  const at = span?.spanContext();
  return at !== undefined && isSpanContextValid(at) ? { trace_id: at.traceId, span_id: at.spanId } : {};
}

const BOUND = Symbol("the ids are among the bindings");

/** Marks a logger that has the ids among its bindings, and with it the children it makes. */
export const idsBound = <Bound extends object>(logger: Bound): Bound => Object.assign(logger, { [BOUND]: true });

/** pino's `mixin`: the ids of the active trace in every line, unless the logger has them bound (pino would write both). */
export const traceMixin = (_fields: object, _level: number, logger: object): object => (BOUND in logger ? {} : traceIds(trace.getActiveSpan()));
