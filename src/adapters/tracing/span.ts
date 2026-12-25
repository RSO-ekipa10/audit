import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import type { Span, SpanOptions, Tracer } from "@opentelemetry/api";

/** Asked for each time: a tracer that is kept would outlive the provider it came from. */
export const tracer = (): Tracer => trace.getTracer("chance");

/** Whether the work at hand belongs to a trace that is kept. Only then is there a span to make. */
export const inTrace = (): boolean => trace.getActiveSpan()?.isRecording() === true;

/**
 * What a span may say about an error: its code or its class. Never the message, which can repeat what was sent: a value
 * PostgreSQL could not read, an address, a URL.
 */
export function errorType(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^\w{1,64}$/.test(code)) return code;
  return error instanceof Error ? error.name : "unknown";
}

export function markFailed(span: Span, type: string): void {
  span.setAttribute("error.type", type);
  span.setStatus({ code: SpanStatusCode.ERROR });
}

/** Runs `work` inside a new span, a child of the active one unless `parent` is given; the span ends with the work. */
export async function inSpan<T>(name: string, options: SpanOptions, work: () => Promise<T>, parent = context.active()): Promise<T> {
  const span = tracer().startSpan(name, options, parent);
  try {
    return await context.with(trace.setSpan(parent, span), work);
  } catch (error) {
    markFailed(span, errorType(error));
    throw error;
  } finally {
    span.end();
  }
}
