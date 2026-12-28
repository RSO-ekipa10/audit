import { parseReceivedEvent } from "../../domain/envelope.js";
import { TenantNotReady } from "../../usecases/errors.js";
import type { ConsumedEventHandler, Logger } from "../../usecases/ports.js";
import { processInTrace } from "../tracing/consumed.js";
import type { Handling } from "../tracing/consumed.js";

// One message from the broker, whatever the broker: parse it, hand it to the use case, and acknowledge only once the use
// case is done, i.e. its transaction committed. Nothing gets lost that way: a crash between the commit and the ack means a
// redelivery, and the inbox row written with the entry makes that redelivery change nothing.

/** What this module needs of a JetStream message. */
export interface Delivery {
  data: Uint8Array;
  subject: string;
  /** The header of that name; null without one. */
  traceparent: string | null;
  /** 1 on the first delivery. */
  deliveryCount: number;
  ack(): void;
  nak(delayMs?: number): void;
  term(reason?: string): void;
}

/** acked: recorded. retry: the handler failed; the broker delivers it again later. dropped: it can never be recorded. */
export type DeliveryResult = "acked" | "retry" | "dropped";

export const RETRY_BASE_MS = 1000;
export const RETRY_MAX_MS = 30_000;
/** After this many deliveries, about eight minutes, the wait doubles on, up to the long one. */
export const PATIENT_DELIVERIES = 20;
export const LONG_RETRY_MAX_MS = 600_000;

const doubled = (base: number, times: number): number => base * 2 ** Math.min(Math.max(times, 0), 10);

/**
 * The wait before the next delivery after the n-th failed one: 1 s, 2 s, 4 s ... 30 s, and from the 21st on 1, 2, 4, 8 and
 * 10 minutes. The broker hands out what comes again before what is new: at 30 s, some ten thousand waiting events of one
 * tenant take all the time there is, and nobody's new events are recorded.
 */
export const retryDelayMs = (deliveryCount: number): number =>
  deliveryCount <= PATIENT_DELIVERIES
    ? Math.min(RETRY_MAX_MS, doubled(RETRY_BASE_MS, deliveryCount - 1))
    : Math.min(LONG_RETRY_MAX_MS, doubled(RETRY_MAX_MS, deliveryCount - PATIENT_DELIVERIES));

/** The delivery about an hour after the first; from there on every sixth is an hour later. The broker keeps no event for ever. */
export const PERSON_FROM = 28;
export const PERSON_EVERY = 6;
const callsPerson = (deliveryCount: number): boolean => deliveryCount >= PERSON_FROM && (deliveryCount - PERSON_FROM) % PERSON_EVERY === 0;

/** What the trace says of a message that was dropped. */
class NotAnEvent extends Error {
  readonly code = "not_an_event";
}

/** Everything about one delivery is in the trace that the message names, its log lines and acknowledgement included. */
export function handleDelivery(delivery: Delivery, handler: ConsumedEventHandler, logger: Logger): Promise<DeliveryResult> {
  return processInTrace(delivery, (handling) => settle(delivery, handler, logger, handling));
}

async function settle(delivery: Delivery, handler: ConsumedEventHandler, logger: Logger, handling: Handling): Promise<DeliveryResult> {
  // Only the subject and the reason are logged, never the body: it is no valid event and could hold anything.
  const drop = (why: string): DeliveryResult => {
    handling.failed(new NotAnEvent(why));
    logger.error({ needsPerson: true, subject: delivery.subject }, `${why}; dropping it`);
    delivery.term(why);
    return "dropped";
  };

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(delivery.data));
  } catch {
    return drop("A consumed message is no JSON");
  }
  const event = parseReceivedEvent(json);
  if (event === null) return drop("A consumed message is no CloudEvent with an id, a type, a source, a tenant and storable text");
  handling.event(event);
  try {
    await handler(event);
  } catch (error) {
    handling.failed(error);
    // Never given up: the event records something that happened. A tenant whose TenantCreated is still to come and a
    // database outage both pass, and the messages behind it go on meanwhile. What does not pass would be lost without a
    // word when the event gets too old for its stream.
    const fields = { eventId: event.id, subject: delivery.subject, deliveryCount: delivery.deliveryCount };
    if (callsPerson(delivery.deliveryCount)) {
      logger.error({ needsPerson: true, ...fields, tenantId: event.tenantId, err: error }, "An event cannot be recorded for an hour or longer; it is lost once its stream no longer keeps it");
    } else if (error instanceof TenantNotReady) logger.info({ ...fields, tenantId: error.tenantId }, "The tenant of a consumed event has no log yet; it comes again");
    else logger.warn({ ...fields, err: error }, "Recording a consumed event failed; it comes again");
    delivery.nak(retryDelayMs(delivery.deliveryCount));
    return "retry";
  }
  delivery.ack();
  return "acked";
}
