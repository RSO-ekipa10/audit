import type { AuditEntry } from "../domain/audit-entry.js";
import { isStorableText } from "../domain/json.js";
import { ValidationFailed } from "./errors.js";
import type { FieldError } from "./errors.js";
import type { EntryQuery, UseCaseDeps } from "./ports.js";

export const DEFAULT_LIMIT = 50;
/** A whole log is read in pages (the export): fewer round trips count for more there than a small answer. */
export const MAX_LIMIT = 500;
export const MAX_TYPES = 20;
const TEXT_MAX_LENGTH = 255;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** Filters and paging as the caller sent them, unchecked. */
export interface ListInput {
  /** Event types; an item may itself be a comma-separated list. */
  type?: readonly string[];
  /** ISO 8601 with a zone. */
  from?: string;
  to?: string;
  correlationId?: string;
  actor?: string;
  subject?: string;
  limit?: number;
  cursor?: string;
}

export interface EntryPage {
  /** Newest first. */
  items: AuditEntry[];
  /** The cursor of the next, older page; null on the last one. */
  nextCursor: string | null;
}

// A cursor means "entries below this seq". Clients get it base64url-encoded so they treat it as opaque and its form can
// change later.
const CURSOR_PREFIX = "seq:";

export const encodeCursor = (seq: number): string => Buffer.from(`${CURSOR_PREFIX}${seq}`, "utf8").toString("base64url");

/** The seq behind a cursor, or null for anything this service did not hand out. */
export function decodeCursor(cursor: string): number | null {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  // The decoder skips characters outside the alphabet, so only an exact re-encoding counts as ours.
  if (Buffer.from(text, "utf8").toString("base64url") !== cursor || !text.startsWith(CURSOR_PREFIX)) return null;
  const digits = text.slice(CURSOR_PREFIX.length);
  if (!/^[1-9]\d{0,15}$/.test(digits)) return null;
  const seq = Number(digits);
  return Number.isSafeInteger(seq) ? seq : null;
}

function timeField(field: string, value: string | undefined, errors: FieldError[]): Date | null {
  if (value === undefined) return null;
  const time = ISO_TIME.test(value) ? new Date(value) : null;
  if (time !== null && !Number.isNaN(time.getTime())) return time;
  errors.push({ field, message: "must be an ISO 8601 date-time with a zone, e.g. 2026-11-01T10:00:00Z" });
  return null;
}

function textField(field: string, value: string | undefined, errors: FieldError[]): string | null {
  if (value === undefined) return null;
  if (value.length >= 1 && value.length <= TEXT_MAX_LENGTH && isStorableText(value)) return value;
  errors.push({ field, message: `must be 1 to ${TEXT_MAX_LENGTH} characters, none of them NUL` });
  return null;
}

/** The type filter: items split at commas and trimmed, empty parts and repeats dropped. */
function typesField(input: readonly string[] | undefined, errors: FieldError[]): string[] {
  const types = [...new Set((input ?? []).flatMap((item) => item.split(",").map((part) => part.trim())).filter((part) => part !== ""))];
  if (types.length > MAX_TYPES) errors.push({ field: "type", message: `at most ${MAX_TYPES} event types` });
  if (types.some((type) => type.length > TEXT_MAX_LENGTH || !isStorableText(type))) {
    errors.push({ field: "type", message: `each event type is at most ${TEXT_MAX_LENGTH} characters, none of them NUL` });
  }
  return types;
}

/**
 * A page of the tenant's log, newest first, under every filter given. The tenant comes from the verified token (the web
 * layer), never from the input. Up to `limit` entries (1 to 500, default 50), with `nextCursor` when older ones follow.
 * Any bad field makes one ValidationFailed naming them all; a tenant without a log is TenantNotReady.
 */
export async function listEntries(deps: UseCaseDeps, tenantId: string, input: ListInput = {}): Promise<EntryPage> {
  const errors: FieldError[] = [];
  const types = typesField(input.type, errors);
  const from = timeField("from", input.from, errors);
  const to = timeField("to", input.to, errors);
  if (from !== null && to !== null && from > to) errors.push({ field: "from", message: "must not be after to" });
  const correlationId = textField("correlationId", input.correlationId, errors);
  const actor = textField("actor", input.actor, errors);
  const subject = textField("subject", input.subject, errors);
  const limit = input.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) errors.push({ field: "limit", message: `must be a whole number from 1 to ${MAX_LIMIT}` });
  const before = input.cursor === undefined ? null : decodeCursor(input.cursor);
  if (input.cursor !== undefined && before === null) errors.push({ field: "cursor", message: "is not a cursor this API returned" });
  if (errors.length > 0) throw new ValidationFailed(errors);

  // One extra row tells whether an older page follows.
  const query: EntryQuery = { types, from, to, correlationId, actor, subject, before, limit: limit + 1 };
  const found = await deps.store.tenantTransaction(tenantId, ({ entries }) => entries.list(query));
  const items = found.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: found.length > limit && last !== undefined ? encodeCursor(last.seq) : null };
}
