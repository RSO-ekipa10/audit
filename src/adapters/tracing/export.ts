import { ROOT_CONTEXT, context } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import type { ExportResult } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { SpanExporter } from "@opentelemetry/sdk-trace";

/** The two methods used here, so that the folder needs no type of the service around it. */
export interface TracingLogger {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

export interface ExportSettings {
  service: string;
  version: string;
  /** The base address of the OTLP receiver, without /v1/traces. */
  endpoint: string;
  logger: TracingLogger;
  sendEveryMs: number;
}

// One batch, its repeats included. The spans of a batch that could not be sent by then are lost.
const SEND_TIMEOUT_MS = 5000;
// A request makes about ten spans of less than a kilobyte. What does not fit any more is dropped, never waited for.
const QUEUE_MAX = 2048;

/** Logs when the traces can no longer be sent and when they can again, not each batch that fails in between. */
function reportingOutages(exporter: SpanExporter, logger: TracingLogger): SpanExporter {
  let lost = 0;
  const report = ({ code, error }: ExportResult, count: number): void => {
    if (code !== ExportResultCode.SUCCESS) {
      if (lost === 0) logger.warn({ err: error }, "The traces cannot be sent; until they can, they are dropped");
      lost += count;
    } else if (lost > 0) {
      logger.info({ lostSpans: lost }, "The traces are sent again");
      lost = 0;
    }
  };
  return {
    export: (spans, done) =>
      exporter.export(spans, (result) => {
        // A batch goes out in the context of the request that started it, whose trace has nothing to do with this.
        context.with(ROOT_CONTEXT, report, undefined, result, spans.length);
        done(result);
      }),
    shutdown: () => exporter.shutdown(),
  };
}

/** Sends the spans in batches, beside the requests. Keeps every trace, except where the caller's sampled flag says no. */
export function createProvider({ service, version, endpoint, logger, sendEveryMs }: ExportSettings): TracerProvider {
  const exporter = new OTLPTraceExporter({ url: `${endpoint.replace(/\/+$/, "")}/v1/traces`, timeoutMillis: SEND_TIMEOUT_MS });
  return new TracerProvider({
    resource: defaultResource().merge(resourceFromAttributes({ "service.name": service, "service.version": version })),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: reportingOutages(exporter, logger),
        maxQueueSize: QUEUE_MAX,
        scheduledDelayMillis: sendEveryMs,
        exportTimeoutMillis: SEND_TIMEOUT_MS + 1000,
      }),
    ],
  });
}
