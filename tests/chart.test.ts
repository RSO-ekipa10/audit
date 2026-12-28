import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { LOG_LEVELS, loadConfig } from "../src/config.js";
import { CONSUMED_STREAMS } from "../src/domain/streams.js";

// What the chart's files say about the metrics port, the address of the traces and the scaling. A chart without the
// scrape annotations, the port name, the NetworkPolicy rule or the variable still lints and renders; Prometheus then
// scrapes nothing and the traces go nowhere, without a word. kubeconform has no schema for a ScaledObject.

const chart = (path: string): string => readFileSync(new URL(`../helm/${path}`, import.meta.url), "utf8");

interface Values {
  replicaCount: number;
  keda: { enabled: boolean; minReplicaCount: number; maxReplicaCount: number; lagThreshold: number; monitoringEndpoint: string; consumers: Array<{ stream: string; consumer: string }> };
  service: { port: number };
  metrics: { port: number };
  tracing: { endpoint: string };
  podAnnotations: Record<string, string>;
  env: Record<string, string>;
  runtime: { LOG_LEVEL: string };
  probes: Record<string, { periodSeconds: number; timeoutSeconds?: number }>;
  networkPolicy: { enabled: boolean; metrics: { namespace: string }; egress: { apps: Record<string, number>; tracesNamespace: string } };
}

interface Schema {
  required?: string[];
  additionalProperties?: boolean;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  propertyNames?: { not?: { pattern?: string; enum?: string[] } };
  properties?: Record<string, Schema>;
}

const values = parse(chart("values.yaml")) as Values;
const schema = JSON.parse(chart("values.schema.json")) as Schema;
const property = (...path: string[]): Schema => path.reduce<Schema>((node, key) => node.properties?.[key] ?? {}, schema);
const deployment = chart("templates/deployment.yaml");
const configmap = chart("templates/configmap.yaml");

const [incoming = "", outgoing = ""] = chart("templates/networkpolicy.yaml").split(/^ {2}egress:\n/m);
/** The ingress rules of the policy template: the text from each "- from:" to the next. */
const rules = incoming.split(/^ {4}- from:\n/m).slice(1);
const ruleFor = (port: string): string => rules.find((rule) => new RegExp(`^ {8}- port: ${port}$`, "m").test(rule)) ?? "";

describe("the settings of the Pod", () => {
  // A value that the service refuses ends it at its start, in the cluster only: nothing else reads these files that closely.
  it.each(["values-dev.yaml", "values-prod.yaml"])("are such as the service takes, with %s", (file) => {
    const { env } = parse(chart(file)) as Partial<Values>;
    const merged: Record<string, string> = { ...values.env, ...env, PORT: String(values.service.port), METRICS_PORT: String(values.metrics.port) };
    // From elsewhere: the public host of the pipeline, and the Secret.
    merged["AUTH_ISSUER"] ||= "https://chance.example/realms/chance";
    expect(() => loadConfig({ ...merged, DATABASE_URL: "postgres://audit:secret@postgres:5432/audit" })).not.toThrow();
  });
});

describe("the metrics port of the Pod", () => {
  it("defaults to 9464, away from the API port", () => {
    expect(values.metrics.port).toBe(9464);
    expect(values.service.port).not.toBe(values.metrics.port);
  });

  it("is the container port named metrics, taken from metrics.port", () => {
    expect(deployment).toMatch(/^ {12}- name: metrics\n {14}containerPort: \{\{ \.Values\.metrics\.port \}\}$/m);
  });

  it("is told to Prometheus by three annotations on the Pod, before any of podAnnotations", () => {
    const annotations = /^ {6}annotations:\n((?: {8}.*\n)+)/m.exec(deployment)?.[1] ?? "";
    expect(annotations).toContain('prometheus.io/scrape: "true"\n');
    expect(annotations).toContain("prometheus.io/port: {{ .Values.metrics.port | quote }}\n");
    expect(annotations).toContain("prometheus.io/path: /metrics\n");
    expect(annotations.indexOf("prometheus.io/path")).toBeLessThan(annotations.indexOf("{{- with .Values.podAnnotations }}"));
    expect(values.podAnnotations).toEqual({});
  });

  it("reaches the service as METRICS_PORT from the same value, never through env", () => {
    expect(configmap).toMatch(/^ {2}METRICS_PORT: \{\{ \.Values\.metrics\.port \| quote \}\}$/m);
    expect(Object.keys(values.env)).not.toContain("METRICS_PORT");
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["PORT", "METRICS_PORT"]));
  });

  it("stops the rendering when it is the API port", () => {
    expect(configmap).toMatch(/^\{\{- if eq \(int \.Values\.metrics\.port\) \(int \.Values\.service\.port\) \}\}\n\{\{- fail "/);
  });

  it("is no port of the Service, which has http alone", () => {
    const ports = chart("templates/service.yaml").split(/^ {2}ports:\n/m)[1] ?? "";
    expect([...ports.matchAll(/^ {4}- name: (\S+)$/gm)].map((match) => match[1])).toEqual(["http"]);
  });
});

describe("the address of the traces", () => {
  it("is empty by default, and reaches the service as OTEL_EXPORTER_OTLP_ENDPOINT only when it is not", () => {
    expect(values.tracing).toEqual({ endpoint: "" });
    expect(configmap).toMatch(/^ {2}\{\{- with \.Values\.tracing\.endpoint \}\}\n {2}OTEL_EXPORTER_OTLP_ENDPOINT: \{\{ \. \| quote \}\}\n {2}\{\{- end \}\}$/m);
    expect(schema.required).toContain("tracing");
  });

  it("is an http or https URL without a login, which the ConfigMap would show, and without a query", () => {
    const endpoint = new RegExp(property("tracing", "endpoint").pattern ?? "$^");
    for (const url of ["", "http://tempo.monitoring:4318", "https://traces.example/otlp"]) expect(endpoint.test(url), url).toBe(true);
    for (const url of ["tempo:4318", "nats://tempo:4318", "https://user:password@traces.example", "http://tempo:4318 ", "http://tempo:4318?a=b"]) {
      expect(endpoint.test(url), url).toBe(false);
    }
  });

  it("is no key of env, and neither is the version, which the image sets", () => {
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["OTEL_EXPORTER_OTLP_ENDPOINT", "SERVICE_VERSION"]));
  });
});

describe("the Secret", () => {
  const code = deployment.replace(/^\s*#.*\n/gm, "");

  it("reaches the service as files and never as environment variables", () => {
    expect(code).not.toMatch(/secretRef|secretKeyRef/);
    expect(code).toContain("- name: app-secrets\n          secret:\n            secretName: {{ .Values.existingSecret }}\n            optional: true\n            defaultMode: 0400\n");
    expect(parse(chart("values.yaml"))).toMatchObject({ existingSecret: "audit-env" });
  });

  it("is mounted read-only in the directory that SECRETS_DIR names, which env cannot change", () => {
    expect(code).toContain("- name: app-secrets\n              mountPath: /run/secrets/app\n              readOnly: true\n");
    expect(code).toContain("- name: SECRETS_DIR\n              value: /run/secrets/app\n");
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["DATABASE_URL", "SECRETS_DIR"]));
  });

  it("can be read by the user of the service through its group alone", () => {
    expect(code).toMatch(/runAsUser: 1000\n\s+runAsGroup: 1000\n\s+fsGroup: 1000\n/);
  });
});

describe("the readiness probe", () => {
  it("waits longer than the 3 s its question to the database may take, and answers before the next one", () => {
    const { timeoutSeconds, periodSeconds } = values.probes["readiness"] ?? { periodSeconds: 0 };
    expect(timeoutSeconds).toBe(4);
    expect(timeoutSeconds).toBeLessThan(periodSeconds);
    expect(deployment).toMatch(/readinessProbe:\n(?: {12}.*\n)*? {12}timeoutSeconds: \{\{ \.Values\.probes\.readiness\.timeoutSeconds \}\}\n/);
  });
});

describe("the NetworkPolicy", () => {
  it("limits who comes in and where the service goes, but not the smoke test, which has the same labels and calls the service", () => {
    expect(incoming).toMatch(/^ {2}policyTypes: \["Ingress", "Egress"\]$/m);
    expect(incoming).toMatch(/matchExpressions:\n +- key: app\.kubernetes\.io\/component\n +operator: NotIn\n +values: \[smoke-test\]\n/);
    expect(chart("templates/tests/smoke-test.yaml")).toContain("app.kubernetes.io/component: smoke-test");
  });

  it("lets the service reach its database and the hosts of its settings, each on its port", () => {
    const named = ["NATS_URL", "AUTH_JWKS_URL"].map((key) => new URL(values.env[key] ?? ""));
    expect(values.networkPolicy.egress.apps).toEqual({ postgres: 5432, ...Object.fromEntries(named.map(({ hostname, port }) => [hostname, Number(port)])) });
    expect(outgoing).toContain("app.kubernetes.io/name: {{ $app | quote }}");
    expect(outgoing).toContain("- port: {{ $port }}");
  });

  it("lets it look up names, and send traces to the port of tracing.endpoint only when there is one", () => {
    expect(outgoing.match(/port: 53$/gm)).toHaveLength(2);
    const traces = /\{\{- with \.Values\.tracing\.endpoint \}\}\n([\s\S]*?)\{\{- end \}\}/.exec(outgoing)?.[1] ?? "";
    expect(traces).toContain("kubernetes.io/metadata.name: {{ $.Values.networkPolicy.egress.tracesNamespace | quote }}");
    expect(traces).toContain('- port: {{ include "audit.portOf" . }}');
    expect(values.networkPolicy.egress.tracesNamespace).toBe("monitoring");
  });

  it("is off by default and names monitoring as the namespace that scrapes", () => {
    expect(values.networkPolicy).toMatchObject({ enabled: false, metrics: { namespace: "monitoring" } });
  });

  it("opens the metrics port to that namespace, whatever Pod of it asks", () => {
    const rule = ruleFor("metrics");
    expect(rule).toContain("kubernetes.io/metadata.name: {{ .Values.networkPolicy.metrics.namespace | quote }}");
    expect(rule).not.toContain("podSelector");
    expect(rule).not.toContain("port: http");
  });

  it("keeps the HTTP port to the gateway and the smoke test, in a rule without the metrics port", () => {
    const rule = ruleFor("http");
    expect(rule).toContain(".Values.networkPolicy.gatewayPodLabels");
    expect(rule).toContain("app.kubernetes.io/component: smoke-test");
    expect(rule).not.toContain("port: metrics");
    expect(rule).not.toContain("networkPolicy.metrics");
    expect(rules).toHaveLength(2);
  });
});

describe("scaling on the backlog", () => {
  const scaledObject = chart("templates/scaledobject.yaml");
  // Without $schema, whose https address Ajv does not know.
  const valid = new Ajv({ strict: false }).compile({ ...schema, $schema: undefined });
  const withKeda = (overrides: object): boolean => valid({ ...values, keda: { ...values.keda, ...overrides } });

  it("is off by default: no ScaledObject at all, and the replica count from the values", () => {
    expect(values).toMatchObject({ replicaCount: 1, keda: { enabled: false } });
    expect(parse(chart("values-prod.yaml"))).not.toHaveProperty("keda");
    expect(scaledObject).toMatch(/^\{\{- if \.Values\.keda\.enabled \}\}\n[^]*\n\{\{- end \}\}\n$/);
  });

  it("leaves the replicas to KEDA while it is on, and never starts a third Pod during an update", () => {
    const [, on, off] = /^spec:\n {2}\{\{- if \.Values\.keda\.enabled \}\}\n([^]*?) {2}\{\{- else \}\}\n([^]*?) {2}\{\{- end \}\}\n {2}selector:/m.exec(deployment) ?? [];
    expect(off).toBe("  replicas: {{ .Values.replicaCount }}\n");
    expect(parse(on ?? "")).toEqual({ strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } } });
  });

  it("targets the Deployment, with the counts of the values", () => {
    const name = '{{ include "audit.fullname" . }}';
    expect(scaledObject).toContain(`  scaleTargetRef:\n    name: ${name}\n  minReplicaCount: {{ .Values.keda.minReplicaCount }}\n  maxReplicaCount: {{ .Values.keda.maxReplicaCount }}\n`);
    expect(deployment).toContain(`metadata:\n  name: ${name}\n`);
    expect(values.keda).toMatchObject({ minReplicaCount: 1, maxReplicaCount: 2 });
  });

  it("has a trigger for each consumer, with the lag as a text, which KEDA wants", () => {
    const trigger = /^ {2}triggers:\n {4}\{\{- range \.Values\.keda\.consumers \}\}\n([^]*?) {4}\{\{- end \}\}$/m.exec(scaledObject)?.[1] ?? "";
    expect(trigger.match(/- type: \S+/g)).toEqual(["- type: nats-jetstream"]);
    expect(trigger).toContain('account: "$G"\n');
    expect(trigger).toContain("stream: {{ .stream | quote }}\n");
    expect(trigger).toContain("consumer: {{ .consumer | quote }}\n");
    expect(trigger).toContain("lagThreshold: {{ $.Values.keda.lagThreshold | quote }}\n");
    expect(trigger).toContain('{{ $.Values.keda.monitoringEndpoint | default (printf "nats.%s.svc.cluster.local:8222" $.Release.Namespace) | quote }}\n');
  });

  it("watches every consumer the service has", () => {
    expect(values.keda.consumers).toEqual(CONSUMED_STREAMS.map(({ stream, consumer }) => ({ stream, consumer })));
  });

  it("is refused with no Pod left, with more than the database has connections for, and without a consumer", () => {
    expect(withKeda({ enabled: true })).toBe(true);
    for (const wrong of [{ minReplicaCount: 0 }, { maxReplicaCount: 3 }, { lagThreshold: 0 }, { lagThreshold: "50" }, { consumers: [] }, { consumers: [{ stream: "MARKETS" }] }, { maxReplicas: 2 }]) {
      expect(withKeda(wrong), JSON.stringify(wrong)).toBe(false);
    }
  });

  it("takes the broker's address as host:port, or none", () => {
    for (const monitoringEndpoint of ["", "nats:8222", "nats.prod.svc.cluster.local:8222"]) expect(withKeda({ monitoringEndpoint }), monitoringEndpoint).toBe(true);
    for (const monitoringEndpoint of ["nats", "http://nats:8222", "nats:8222/jsz", "nats:0", ":8222", "nats: 8222"]) expect(withKeda({ monitoringEndpoint }), monitoringEndpoint).toBe(false);
  });
});

describe("values.schema.json", () => {
  it("requires metrics.port, a port number and nothing beside it", () => {
    expect(schema.required).toContain("metrics");
    expect(property("metrics")).toMatchObject({ additionalProperties: false, required: ["port"] });
    expect(property("metrics", "port")).toMatchObject({ minimum: 1, maximum: 65535 });
  });

  it("takes only a namespace name for the namespace that scrapes", () => {
    const pattern = new RegExp(property("networkPolicy", "metrics", "namespace").pattern ?? "$^");
    for (const name of ["monitoring", "prometheus-2", "m"]) expect(pattern.test(name), name).toBe(true);
    for (const name of ["", "Monitoring", "moni_toring", "-monitoring", "monitoring-", "ops/monitoring", "m".repeat(64)]) expect(pattern.test(name), name).toBe(false);
  });

  it("refuses prometheus.io annotations among podAnnotations: they would repeat the chart's own keys", () => {
    const refused = new RegExp(property("podAnnotations").propertyNames?.not?.pattern ?? "$^");
    for (const key of ["prometheus.io/scrape", "prometheus.io/port", "prometheus.io/path"]) expect(refused.test(key), key).toBe(true);
    for (const key of ["checksum/app-env", "example.org/prometheus.io/port", "team.example/owner"]) expect(refused.test(key), key).toBe(false);
  });
});

describe("the runtime key", () => {
  it("is the log level alone, one the service knows, as a text", () => {
    expect(values.runtime).toEqual({ LOG_LEVEL: "info" });
    expect(LOG_LEVELS).toContain((parse(chart("values-dev.yaml")) as Values).runtime.LOG_LEVEL);
    expect(property("runtime")).toMatchObject({ additionalProperties: false, properties: { LOG_LEVEL: { enum: LOG_LEVELS } } });
  });

  it("is never set through env, which would win over the file and hold it for good", () => {
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["LOG_LEVEL", "RUNTIME_CONFIG_DIR"]));
    for (const name of ["values.yaml", "values-dev.yaml", "values-prod.yaml"]) expect((parse(chart(name)) as Values).env, name).not.toHaveProperty("LOG_LEVEL");
  });

  it("reaches the service as a file of a mounted directory, whose change restarts no Pod", () => {
    const template = chart("templates/runtime-configmap.yaml");
    expect(template).toContain(`  runtime.json: |\n    {{- toPrettyJson .Values.runtime | nindent 4 }}`);
    expect(configmap).toContain('RUNTIME_CONFIG_DIR: {{ include "audit.runtimeDir" . | quote }}');
    expect(deployment).toContain('- name: runtime\n              mountPath: {{ include "audit.runtimeDir" . }}\n              readOnly: true\n');
    expect(deployment).not.toMatch(/^\s+subPath:/m);
    expect([...deployment.matchAll(/checksum\/.*/g)].join()).not.toContain("runtime");
  });
});

describe("the canary", () => {
  const canary = chart("templates/canary.yaml");
  const helpers = chart("templates/_helpers.tpl");
  const helper = (called: string): string => helpers.split(`{{- define "audit.${called}" -}}\n`)[1]?.split("\n{{- end -}}")[0] ?? "";

  it("is off unless the repository deployments turns it on, since only Argo CD removes it again", () => {
    expect(parse(chart("values.yaml"))).toMatchObject({ canary: { enabled: false, seconds: 60 } });
    expect(parse(chart("values-prod.yaml"))).not.toHaveProperty("canary");
  });

  it("comes before everything else of the version, its ConfigMaps first, and goes when the version is in", () => {
    expect(helper("canaryHook")).toContain("argocd.argoproj.io/hook: Sync\n");
    expect(helper("canaryHook")).toContain("argocd.argoproj.io/hook-delete-policy: BeforeHookCreation,HookSucceeded");
    expect(canary).toContain('set $map.metadata "annotations" (include "audit.canaryHook" "-2" | fromYaml)');
    expect(canary).toContain('set $deployment.metadata "annotations" (include "audit.canaryHook" "-1" | fromYaml)');
  });

  it("gets requests through the Service, but is no Pod of the Deployment", () => {
    expect(canary).toContain('set $deployment.spec.selector.matchLabels "track" "canary"');
    expect(canary).toContain('set $deployment.spec.template.metadata.labels "track" "canary"');
    expect(helper("selectorLabels")).not.toBe("");
    expect(helper("selectorLabels")).not.toContain("track");
  });

  it("is judged by what the smoke test after the deploy asks", () => {
    expect(helper("smokeTest")).toContain("HTTP/1.1 401");
    for (const template of [canary, chart("templates/tests/smoke-test.yaml")]) expect(template).toContain('include "audit.smokeTest" .');
  });

  it("leaves the Pod beside it its database connections", () => {
    expect(canary).toContain('set $map.data "DATABASE_POOL_MAX" "2"');
  });

  it("is not made with KEDA, whose second Pod needs the connections", () => {
    expect(canary.split("\n")[0]).toBe("{{- if and .Values.canary.enabled (not .Values.keda.enabled) }}");
  });
});
