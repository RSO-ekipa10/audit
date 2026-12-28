// JSON schemas of the routes: they check the input and shape the output. contracts/openapi.yaml describes the same API
// for its clients, and tests/contracts holds the two together.

const fieldError = {
  type: "object",
  properties: { field: { type: "string" }, message: { type: "string" } },
} as const;

export const problemSchema = {
  type: "object",
  properties: {
    type: { type: "string" },
    title: { type: "string" },
    status: { type: "integer" },
    detail: { type: "string" },
    instance: { type: "string" },
    code: { type: "string" },
    errors: { type: "array", items: fieldError },
  },
} as const;

const errorResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

const shortText = { type: "string", minLength: 1, maxLength: 255 } as const;
const nullableText = { type: ["string", "null"] } as const;

// No type on payload: audit keeps whatever JSON the event's data was, a list or a bare number included.
const entry = {
  type: "object",
  properties: {
    seq: { type: "integer" },
    eventId: { type: "string" },
    eventType: { type: "string" },
    source: { type: "string" },
    subject: { type: "string" },
    actor: nullableText,
    occurredAt: { type: "string" },
    recordedAt: { type: "string" },
    correlationId: nullableText,
    causationId: nullableText,
    payload: {},
    prevHash: { type: "string" },
    hash: { type: "string" },
  },
} as const;

/** Where the next piece of a verification starts; its fields are the parameters of that request. */
const next = { type: ["object", "null"], properties: { after: { type: "integer" }, hash: { type: "string" } } } as const;

export const schemas = {
  health: {
    response: {
      200: { type: "object", properties: { status: { type: "string" } } },
      ...errorResponses,
    },
  },
  list: {
    // Parameters not named here pass unread: none of them can pick a tenant, that is the token's alone.
    querystring: {
      type: "object",
      properties: {
        // The app coerces a lone `type=a` into a one-item list; the use case splits `type=a,b` at the commas.
        type: { type: "array", maxItems: 20, items: shortText },
        from: { type: "string", format: "date-time" },
        to: { type: "string", format: "date-time" },
        correlationId: shortText,
        actor: shortText,
        subject: shortText,
        limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
        cursor: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
    response: {
      200: {
        type: "object",
        properties: { items: { type: "array", items: entry }, nextCursor: nullableText },
      },
      ...errorResponses,
    },
  },
  verify: {
    querystring: {
      type: "object",
      properties: {
        after: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
      dependencies: { after: ["hash"], hash: ["after"] },
    },
    response: {
      200: {
        type: "object",
        properties: { valid: { type: "boolean" }, entries: { type: "integer" }, brokenAtSeq: { type: ["integer", "null"] }, next },
      },
      ...errorResponses,
    },
  },
} as const;
