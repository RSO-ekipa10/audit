import { readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACTOR_KEYS, SUBJECT_KEYS, buildEntry } from "../../src/domain/audit-entry.js";
import { parseReceivedEvent } from "../../src/domain/envelope.js";
import { canonicalEntry, computeHash, verifyChain } from "../../src/domain/hash-chain.js";
import { CONSUMED_STREAMS } from "../../src/domain/streams.js";
import { entryJson } from "../../src/web/routes/audit.js";
import { schemas } from "../../src/web/schemas.js";
import { asyncapi, documentedBodies, eventErrors, openapi, resolve, responseErrors, schemaErrors } from "../support/contracts.js";
import { EVENT_TIME, MARKET_ID, TENANT_A, cloudEvent, createHarness, eventId, receivedEvent } from "../support/harness.js";

// The contracts were written first. These tests keep the code to them: the routes, the query parameters, the bodies
// and the consumed streams are compared with the two files, so neither side changes alone.

const VERBS = ["get", "put", "post", "delete", "patch", "options", "head", "trace"];

interface Operation {
  path: string;
  method: string;
  operationId?: string;
  security?: unknown[];
  parameters?: Array<{ name?: string; $ref?: string }>;
  responses: Record<string, any>;
}

/** Every operation of contracts/openapi.yaml, flat. */
const operations: Operation[] = Object.entries(openapi["paths"] as Record<string, Record<string, object>>).flatMap(([path, item]) =>
  Object.entries(item)
    .filter(([key]) => VERBS.includes(key))
    .map(([method, operation]) => ({ path, method, ...operation }) as Operation),
);
const named = (operation: Operation): string => `${operation.method.toUpperCase()} ${operation.path}`;
// An operation without its own `security` takes the document's, which asks for a bearer token.
const isOpen = (operation: Operation): boolean => Array.isArray(operation.security) && operation.security.length === 0;
const guarded = operations.filter((operation) => !isOpen(operation));

describe("contracts/openapi.yaml and the routes", () => {
  type Harness = Awaited<ReturnType<typeof createHarness>>;
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.app.close();
  });

  it("documents every route the application has, and nothing it has not", () => {
    const registered = h.app.registeredRoutes.map((route) => `${route.method} ${route.url.replace(/:(\w+)/g, "{$1}")}`).sort();
    expect(operations.map(named).sort()).toEqual(registered);
    expect(registered).toEqual(["GET /health/live", "GET /health/ready", "GET /health/startup", "GET /v1/audit", "GET /v1/audit/verify"]);
  });

  it("describes what the probes answer, up and shutting down", async () => {
    for (const path of ["/health/startup", "/health/ready", "/health/live"]) {
      expect(responseErrors(path, "get", 200, (await h.app.inject({ method: "GET", url: path })).json()), path).toEqual([]);
    }
    h.setDraining(true);
    try {
      const draining = await h.app.inject({ method: "GET", url: "/health/ready" });
      expect(draining.statusCode).toBe(503);
      expect(responseErrors("/health/ready", "get", 503, draining.json())).toEqual([]);
    } finally {
      h.setDraining(false);
    }
  });
});

describe("contracts/openapi.yaml as a document", () => {
  it("is OpenAPI 3.1 and asks for a bearer JWT unless an operation says otherwise", () => {
    expect(openapi["openapi"]).toMatch(/^3\.1\.\d+$/);
    expect(openapi["components"].securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
    expect(openapi["security"]).toEqual([{ bearerAuth: [] }]);
  });

  it("gives every operation an id of its own", () => {
    const ids = operations.map((operation) => operation.operationId);
    expect(ids.every((id) => typeof id === "string" && id !== "")).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("has no reference that points nowhere", () => {
    const references = [...JSON.stringify(openapi).matchAll(/"\$ref":"([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(references.length).toBeGreaterThan(10);
    for (const $ref of references) {
      expect($ref, "only references inside the file").toMatch(/^#\//);
      expect(resolve(openapi, { $ref }), $ref).toBeDefined();
    }
  });

  it("only reads: every operation is a GET", () => {
    expect(operations.filter((operation) => operation.method !== "get").map(named)).toEqual([]);
  });

  it("names a tenant in no path and no parameter: the tenant is the token's", () => {
    for (const operation of operations) {
      expect(operation.path).not.toMatch(/tenant/i);
      for (const parameter of operation.parameters ?? []) expect(resolve(openapi, parameter).name, named(operation)).not.toMatch(/tenant/i);
    }
  });

  it("leaves only the probes open", () => {
    expect(operations.filter(isOpen).map(named).sort()).toEqual(["GET /health/live", "GET /health/ready", "GET /health/startup"]);
    expect(guarded.map(named)).toEqual(["GET /v1/audit", "GET /v1/audit/verify"]);
  });

  it("answers 401, 403, 429 and 503 the same way on every guarded operation", () => {
    for (const operation of guarded) {
      expect(operation.responses["401"], named(operation)).toEqual({ $ref: "#/components/responses/Unauthorized" });
      expect(operation.responses["403"], named(operation)).toEqual({ $ref: "#/components/responses/Forbidden" });
      expect(operation.responses["429"], named(operation)).toEqual({ $ref: "#/components/responses/TooManyRequests" });
      expect(operation.responses["503"], named(operation)).toEqual({ $ref: "#/components/responses/ServiceUnavailable" });
    }
  });

  it("tells the caller of a 503 when to come back, and of a 401 how to authenticate", () => {
    const { ServiceUnavailable, Unauthorized } = openapi["components"].responses;
    expect(ServiceUnavailable.headers["Retry-After"]).toMatchObject({ schema: { type: "integer" } });
    expect(Unauthorized.headers["WWW-Authenticate"]).toMatchObject({ schema: { type: "string" } });
    for (const code of ["identity_provider_unavailable", "tenant_not_ready", "verify_busy"]) expect(ServiceUnavailable.description, code).toContain(`\`${code}\``);
  });

  it("sends every error as problem+json and nothing else", () => {
    for (const operation of operations) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (Number(status) < 400) continue;
        expect(Object.keys(resolve(openapi, response).content), `${named(operation)} ${status}`).toEqual(["application/problem+json"]);
      }
    }
  });
});

describe("the examples of contracts/openapi.yaml", () => {
  const bodies = documentedBodies();

  it("are there for every body, and each fits its schema", () => {
    for (const { where, schema, examples } of bodies) {
      expect(examples.length, where).toBeGreaterThan(0);
      for (const example of examples) expect(schemaErrors(schema, example), where).toEqual([]);
    }
  });

  it("show problems as the web layer writes them", () => {
    for (const { where, status = 0, examples } of bodies.filter((body) => (body.status ?? 0) >= 400)) {
      for (const example of examples as Array<{ code: string; detail: string }>) {
        expect(example, where).toMatchObject({
          type: `urn:chance:problem:${example.code.replaceAll("_", "-")}`,
          title: STATUS_CODES[status],
          status,
          instance: expect.stringMatching(/^\/(v1|health)\//),
        });
        expect(example.detail, where).not.toBe("");
      }
    }
  });

  // A reader may check the rule of contracts/README.md on them.
  it("show entries of a real chain: every hash is the entry's own, and each entry links to the one below", () => {
    const [page] = bodies.find(({ where }) => where === "listAuditEntries 200")?.examples as [{ items: Array<ReturnType<typeof entryJson>> }];
    expect(page.items.length).toBeGreaterThan(1);
    page.items.forEach((entry, index) => {
      const older = page.items[index + 1];
      expect(computeHash({ ...entry, occurredAt: new Date(entry.occurredAt) }), `seq ${entry.seq}`).toBe(entry.hash);
      if (older !== undefined) expect([entry.seq, entry.prevHash], `seq ${entry.seq}`).toEqual([older.seq + 1, older.hash]);
    });
  });
});

describe("the query parameters of GET /v1/audit", () => {
  const documented = new Map<string, Record<string, any>>(
    (openapi["paths"]["/v1/audit"].get.parameters as object[]).map((parameter) => {
      const { name, ...rest } = resolve(openapi, parameter) as { name: string } & Record<string, any>;
      return [name, rest];
    }),
  );

  it("are the six filters, the limit and the cursor, all optional and all in the query", () => {
    expect([...documented.keys()]).toEqual(["type", "from", "to", "correlationId", "actor", "subject", "limit", "cursor"]);
    for (const [name, parameter] of documented) expect(parameter, name).toMatchObject({ in: "query", required: false });
  });

  it("take several types as a repeated parameter", () => {
    expect(documented.get("type")).toMatchObject({ style: "form", explode: true, schema: { type: "array", maxItems: 20 } });
  });

  it("page by 50 unless told otherwise, 1 to 500", () => {
    expect(documented.get("limit")?.["schema"]).toMatchObject({ type: "integer", minimum: 1, maximum: 500, default: 50 });
  });

  it("are validated by the route exactly as documented: the same names, types, formats, limits and defaults", () => {
    const implemented: Record<string, Record<string, unknown>> = schemas.list.querystring.properties;
    expect(Object.keys(implemented).sort()).toEqual([...documented.keys()].sort());
    const compared = ["type", "format", "minimum", "maximum", "default", "minLength", "maxLength", "maxItems"];
    const only = (schema: Record<string, unknown> | undefined) => Object.fromEntries(compared.map((key) => [key, schema?.[key]]));
    for (const [name, parameter] of documented) {
      expect(only(implemented[name]), name).toEqual(only(parameter["schema"]));
      expect(only(implemented[name]?.["items"] as Record<string, unknown>), `${name} items`).toEqual(only(parameter["schema"].items));
    }
  });
});

describe("the bodies of contracts/openapi.yaml and what the code sends", () => {
  const first = buildEntry(receivedEvent({ data: { marketId: MARKET_ID, adminId: "admin-1", question: "Q?" } }), EVENT_TIME, null);
  // No correlation or causation id, no actor, and data that is a list.
  const second = buildEntry(receivedEvent({ id: eventId(2), correlationid: undefined, causationid: undefined, data: [1, "x"] }), EVENT_TIME, first);
  const page = (items: object[], nextCursor: string | null = null) => ({ items, nextCursor });
  const listErrors = (body: unknown): string[] => responseErrors("/v1/audit", "get", 200, body);

  it("take a page of entries as the route writes them, nulls and any payload included", () => {
    expect(listErrors(page([second, first].map(entryJson)))).toEqual([]);
    expect(listErrors(page([], "abc"))).toEqual([]);
  });

  it("list the fields of an entry that the route sends, all of them required", () => {
    const entry = openapi["components"].schemas.AuditEntry;
    expect(Object.keys(entry.properties).sort()).toEqual(Object.keys(entryJson(first)).sort());
    expect([...entry.required].sort()).toEqual(Object.keys(entry.properties).sort());
    expect(Object.keys(schemas.list.response[200].properties.items.items.properties).sort()).toEqual(Object.keys(entry.properties).sort());
  });

  it.each<[string, (entry: Record<string, unknown>) => Record<string, unknown>]>([
    ["without its hash", ({ hash: _hash, ...rest }) => rest],
    ["without a payload", ({ payload: _payload, ...rest }) => rest],
    ["with a hash that is no SHA-256", (entry) => ({ ...entry, hash: "abc" })],
    ["with an upper-case previous hash", (entry) => ({ ...entry, prevHash: "A".repeat(64) })],
    ["with seq 0", (entry) => ({ ...entry, seq: 0 })],
    ["with a time that is none", (entry) => ({ ...entry, occurredAt: "yesterday" })],
    ["with an actor that is a number", (entry) => ({ ...entry, actor: 7 })],
  ])("refuse an entry %s", (_what, spoil) => {
    expect(listErrors(page([spoil(entryJson(first))]))).not.toEqual([]);
  });

  it("refuse a page without nextCursor", () => {
    expect(listErrors({ items: [entryJson(first)] })).not.toEqual([]);
  });

  it("take what a verification returns, intact or broken, and nothing less", () => {
    const verifyErrors = (body: unknown): string[] => responseErrors("/v1/audit/verify", "get", 200, body);
    const next = { after: 2, hash: second.hash };
    expect(verifyErrors({ ...verifyChain([first, second]), next })).toEqual([]);
    for (const entries of [[first, second], [second], []]) expect(verifyErrors({ ...verifyChain(entries), next: null })).toEqual([]);
    expect(verifyErrors(verifyChain([]))).not.toEqual([]);
    expect(verifyErrors({ ...verifyChain([]), next: { after: 2 } })).not.toEqual([]);
    expect(verifyErrors({ valid: true, entries: 0, next: null })).not.toEqual([]);
    expect(verifyErrors({ valid: true, entries: -1, brokenAtSeq: null, next: null })).not.toEqual([]);
    expect(Object.keys(schemas.verify.response[200].properties).sort()).toEqual(Object.keys(openapi["components"].schemas.VerifyResult.properties).sort());
  });

  it("have in `next` of a verification what its next request takes, under the same names and limits", () => {
    const parameters = openapi["paths"]["/v1/audit/verify"].get.parameters as { name: string; schema: Record<string, unknown> }[];
    const taken: Record<string, Record<string, unknown>> = schemas.verify.querystring.properties;
    expect(parameters.map(({ name }) => name)).toEqual(["after", "hash"]);
    expect(Object.keys(openapi["components"].schemas.VerifyResult.properties.next.properties)).toEqual(Object.keys(taken));
    for (const { name, schema } of parameters) {
      for (const key of ["type", "minimum", "maximum", "pattern"]) expect(taken[name]?.[key], `${name} ${key}`).toBe(schema[key]);
    }
  });

  it("take a problem as the web layer writes it, with and without field errors", () => {
    const problem = { type: "urn:chance:problem:forbidden", title: "Forbidden", status: 403, detail: "The tenant-admin role is required", instance: "/v1/audit", code: "forbidden" };
    expect(responseErrors("/v1/audit", "get", 403, problem)).toEqual([]);
    expect(responseErrors("/v1/audit", "get", 400, { ...problem, status: 400, errors: [{ field: "limit", message: "must be >= 1" }] })).toEqual([]);
    expect(responseErrors("/v1/audit", "get", 400, { ...problem, status: 400, errors: [{ field: "limit" }] })).not.toEqual([]);
    expect(Object.keys(openapi["components"].schemas.Problem.properties).sort()).toEqual(Object.keys(schemas.health.response["4xx"].properties).sort());
  });

  it("do not answer what the contract leaves out", () => {
    expect(responseErrors("/v1/audit", "get", 418, {})).not.toEqual([]);
    expect(responseErrors("/v1/audit", "delete", 204, {})).not.toEqual([]);
  });
});

describe("contracts/README.md", () => {
  const readme = readFileSync(new URL("../../contracts/README.md", import.meta.url), "utf8");

  it("lists the hashed fields the canonical text really has", () => {
    const sentence = /names of their database columns:([^.]+)\./.exec(readme)?.[1] ?? "";
    const listed = [...sentence.matchAll(/`(\w+)`/g)].map((match) => match[1]);
    const hashed = Object.keys(JSON.parse(canonicalEntry(buildEntry(receivedEvent(), EVENT_TIME, null))) as object);
    expect(listed).toEqual(hashed);
  });

  it("names every consumed stream with its subjects", () => {
    for (const { stream, subjects } of CONSUMED_STREAMS) expect(readme).toContain(`| \`${stream}\` | \`${subjects}\` |`);
  });
});

describe("contracts/asyncapi.yaml", () => {
  const channels = Object.values(asyncapi["channels"] as Record<string, { address: string; description: string }>);
  const received = Object.values(asyncapi["operations"] as Record<string, { action: string; summary: string; channel: { $ref: string } }>);

  it("is AsyncAPI 3.0 and only receives: audit publishes nothing", () => {
    expect(asyncapi["asyncapi"]).toMatch(/^3\.0\.\d+$/);
    expect(received.map((operation) => operation.action)).toEqual(CONSUMED_STREAMS.map(() => "receive"));
  });

  it("has one channel per consumed stream, at the stream's subjects", () => {
    const addresses = CONSUMED_STREAMS.map((stream) => `${stream.subjects.replace(/>$/, "")}{event}.{tenantId}`);
    expect(channels.map((channel) => channel.address).sort()).toEqual(addresses.sort());
    for (const { stream, subjects } of CONSUMED_STREAMS) {
      expect(channels.filter((channel) => channel.description.includes(`\`${stream}\``) && channel.description.includes(`\`${subjects}\``)), stream).toHaveLength(1);
    }
  });

  it("names the durable consumer of every stream, on an operation of that stream's channel", () => {
    for (const { stream, consumer } of CONSUMED_STREAMS) {
      const operation = received.find((candidate) => candidate.summary.includes(`\`${consumer}\``) && candidate.summary.includes(stream));
      expect(operation, consumer).toBeDefined();
      expect((resolve(asyncapi, operation?.channel) as { description: string }).description, consumer).toContain(`\`${stream}\``);
    }
  });

  const envelopeErrors = (event: unknown): string[] => eventErrors("CloudEventEnvelope", event);
  const minimal = { specversion: "1.0", id: "e-1", source: "/chance/payments", type: "t", tenantid: TENANT_A };

  it.each<[string, Record<string, unknown>]>([
    ["of a known type", cloudEvent()],
    ["of a type nobody has seen", cloudEvent({ type: "si.chance.future.WidgetRetired.v9", source: "/chance/future", data: { anything: [1, 2] } })],
    ["whose data is a list", cloudEvent({ data: [1, "two"] })],
    ["with the required attributes only", minimal],
  ])("takes an envelope %s, and so does the parser", (_what, event) => {
    expect(envelopeErrors(event)).toEqual([]);
    expect(parseReceivedEvent(event)).not.toBeNull();
  });

  it.each(["specversion", "id", "source", "type", "tenantid"])("refuses an envelope without %s, and so does the parser", (attribute) => {
    const { [attribute]: _dropped, ...rest } = cloudEvent();
    expect(envelopeErrors(rest)).not.toEqual([]);
    expect(parseReceivedEvent(rest)).toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ["another specversion", { specversion: "0.3" }],
    ["a tenant id that is no UUID", { tenantid: "acme" }],
    ["an empty id", { id: "" }],
    ["a type of 256 characters", { type: "t".repeat(256) }],
  ])("refuses %s, and so does the parser", (_what, change) => {
    expect(envelopeErrors(cloudEvent(change))).not.toEqual([]);
    expect(parseReceivedEvent(cloudEvent(change))).toBeNull();
  });

  it("refuses an unknown schema name instead of passing everything", () => {
    expect(eventErrors("NoSuchSchema", cloudEvent())).not.toEqual([]);
  });

  it("names the keys of the data that the domain reads the subject and the actor from", () => {
    const data = asyncapi["components"].schemas.CloudEventEnvelope.properties.data.description as string;
    for (const key of [...SUBJECT_KEYS, ...ACTOR_KEYS]) expect(data, key).toContain(`\`${key}\``);
  });
});
