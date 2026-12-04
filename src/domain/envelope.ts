import { isStorableJson, isStorableText } from "./json.js";
import type { JsonValue } from "./json.js";

// What the consumer receives is untrusted until parseReceivedEvent accepts it. A message it refuses can never become
// valid by redelivery, so the consumer terminates it and logs why.

/** Column limit for an id, type, source or correlation id. */
export const TEXT_MAX_LENGTH = 255;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RFC_3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** A CloudEvents 1.0 envelope cut down to what an entry records. */
export interface ReceivedEvent {
  id: string;
  type: string;
  source: string;
  /** The "tenantid" extension, lower case. */
  tenantId: string;
  /** The "time" attribute, or null when it is missing or not RFC 3339. */
  time: Date | null;
  /** The "correlationid" extension, or null when it is missing or not usable text. */
  correlationId: string | null;
  /** The "causationid" extension, the same way. */
  causationId: string | null;
  /** The "data" as it came, of any type; an empty object when there is none. */
  data: JsonValue;
}

export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/** Text of 1 to TEXT_MAX_LENGTH characters that PostgreSQL keeps as it is, or null. */
export function boundedText(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > TEXT_MAX_LENGTH) return null;
  return isStorableText(value) ? value : null;
}

function timeOf(value: unknown): Date | null {
  if (typeof value !== "string" || !RFC_3339.test(value)) return null;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The envelope, or null without specversion "1.0", without an id, type and source of usable text, without a UUID
 * tenant id, or with data a jsonb column cannot keep. The type is not checked against a list: audit records event types
 * it has never heard of. Attributes an entry does not keep (subject, datacontenttype ...) are dropped.
 */
export function parseReceivedEvent(value: unknown): ReceivedEvent | null {
  if (!isObject(value) || value["specversion"] !== "1.0") return null;
  const id = boundedText(value["id"]);
  const type = boundedText(value["type"]);
  const source = boundedText(value["source"]);
  const tenantId = value["tenantid"];
  if (id === null || type === null || source === null || !isUuid(tenantId)) return null;
  const data = value["data"] ?? {};
  if (!isStorableJson(data)) return null;
  return {
    id,
    type,
    source,
    tenantId: tenantId.toLowerCase(),
    time: timeOf(value["time"]),
    correlationId: boundedText(value["correlationid"]),
    causationId: boundedText(value["causationid"]),
    data,
  };
}

/** TenantCreated of the tenants service, any version: it makes the consumer create the tenant's schema. */
export const TENANT_CREATED = /^si\.chance\.tenants\.TenantCreated\.v\d+$/;

export const isTenantCreated = (event: Pick<ReceivedEvent, "type">): boolean => TENANT_CREATED.test(event.type);
