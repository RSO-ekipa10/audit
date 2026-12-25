import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ReceivedSpan {
  name: string;
  /** As OTLP numbers them. */
  kind: "internal" | "server" | "client" | "producer" | "consumer";
  traceId: string;
  spanId: string;
  /** Null for the first span of a trace. */
  parentSpanId: string | null;
  attributes: Record<string, unknown>;
  failed: boolean;
}

interface OtlpAttribute {
  key: string;
  value: Record<string, unknown>;
}

interface OtlpBody {
  resourceSpans: {
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: { spans: { name: string; kind: number; traceId: string; spanId: string; parentSpanId?: string; attributes: OtlpAttribute[]; status: { code: number } }[] }[];
  }[];
}

const KINDS = ["internal", "internal", "server", "client", "producer", "consumer"] as const;
const record = (attributes: OtlpAttribute[]) => Object.fromEntries(attributes.map(({ key, value }) => [key, Object.values(value)[0]]));

/** What the service sends its traces to: takes OTLP in JSON and keeps it, raw and span by span. */
export async function startTraceStore() {
  const bodies: string[] = [];
  let answer: "accept" | "refuse" | "hang" = "accept";
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (answer === "hang") return;
    if (answer === "refuse" || request.url !== "/v1/traces") {
      response.writeHead(400).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const resourceSpans = () => bodies.flatMap((body) => (JSON.parse(body) as OtlpBody).resourceSpans);

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Everything received, as it came. */
    raw: () => bodies.join("\n"),
    resources: () => resourceSpans().map(({ resource }) => record(resource.attributes)),
    /** In the order they ended. */
    spans: (): ReceivedSpan[] =>
      resourceSpans()
        .flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))
        .map(({ name, kind, traceId, spanId, parentSpanId, attributes, status }) => ({
          name,
          kind: KINDS[kind] ?? "internal",
          traceId,
          spanId,
          parentSpanId: parentSpanId || null,
          attributes: record(attributes),
          failed: status.code === 2,
        })),
    behave(as: typeof answer): void {
      answer = as;
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
