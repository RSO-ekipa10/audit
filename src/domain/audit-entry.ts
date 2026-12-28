import { boundedText } from "./envelope.js";
import type { ReceivedEvent } from "./envelope.js";
import { GENESIS_HASH, computeHash } from "./hash-chain.js";
import type { JsonValue } from "./json.js";

// A tenant's log entry, built from a received event. Pure: the consumer decides when to append, the store where.

/** What an event gives an entry: everything except its place in the chain. */
export interface EntryFields {
  eventId: string;
  eventType: string;
  source: string;
  /** See SUBJECT_KEYS. */
  subject: string;
  /** See ACTOR_KEYS and CREATOR_EVENTS; null when the data names nobody. */
  actor: string | null;
  /** The event's time, or the recording time when it has none. */
  occurredAt: Date;
  /** When audit stored it; outside the hash. */
  recordedAt: Date;
  correlationId: string | null;
  causationId: string | null;
  payload: JsonValue;
}

/** A stored entry: its fields and its place in the tenant's chain. */
export interface AuditEntry extends EntryFields {
  /** 1, 2, 3 ... per tenant, no gaps. */
  seq: number;
  /** The previous entry's hash; GENESIS_HASH for seq 1. */
  prevHash: string;
  hash: string;
}

/** The newest entry of a chain, which the next one links to. */
export interface ChainHead {
  seq: number;
  hash: string;
}

/** Data keys naming the subject, in order of preference; the envelope's tenant id when none is there. */
export const SUBJECT_KEYS = ["marketId", "depositId", "withdrawalId", "userId", "tenantId"] as const;

/** Events about a person: a join through a share link names the market of the link as well. */
export const PERSON_EVENTS: readonly string[] = ["si.chance.tenants.MemberJoined.v1"];

/** Data keys naming who caused the event, in order of preference. A changed role has two people: `changedBy` changed that of `userId`. */
export const ACTOR_KEYS = ["actorId", "changedBy", "closedBy", "resolvedBy", "userId", "adminId"] as const;

/** `creatorId` is the actor of these alone: only its creator opens a market, with their own credits, but any admin resolves it. */
export const CREATOR_EVENTS: readonly string[] = ["si.chance.markets.MarketOpened.v1", "si.chance.trading.MarketFunded.v1"];

/** The value of the first key the data holds as usable text; data that is not an object holds none. */
function firstText(data: JsonValue, keys: readonly string[]): string | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  for (const key of keys) {
    const text = boundedText(data[key]);
    if (text !== null) return text;
  }
  return null;
}

const subjectOf = (event: ReceivedEvent): string =>
  (PERSON_EVENTS.includes(event.type) ? firstText(event.data, ["userId"]) : null) ?? firstText(event.data, SUBJECT_KEYS) ?? event.tenantId;

const actorOf = (event: ReceivedEvent): string | null =>
  firstText(event.data, ACTOR_KEYS) ?? (CREATOR_EVENTS.includes(event.type) ? firstText(event.data, ["creatorId"]) : null);

/** An entry's fields for an event. One of an unknown type gets whatever ids its data holds. */
export function entryFields(event: ReceivedEvent, recordedAt: Date): EntryFields {
  return {
    eventId: event.id,
    eventType: event.type,
    source: event.source,
    subject: subjectOf(event),
    actor: actorOf(event),
    occurredAt: event.time ?? recordedAt,
    recordedAt,
    correlationId: event.correlationId,
    causationId: event.causationId,
    payload: event.data,
  };
}

/** The entry after `head` (or the tenant's first when head is null), with its hash. */
export function buildEntry(event: ReceivedEvent, recordedAt: Date, head: ChainHead | null): AuditEntry {
  const linked = {
    ...entryFields(event, recordedAt),
    seq: head === null ? 1 : head.seq + 1,
    prevHash: head === null ? GENESIS_HASH : head.hash,
  };
  return { ...linked, hash: computeHash(linked) };
}
